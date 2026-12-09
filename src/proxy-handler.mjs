// @ts-check

import { createMatroskaStripStream } from './ebml-strip.mjs';
import { unsealUpstreamHeaders, verifyProxyTicket } from './crypto-ticket.mjs';

const EXPOSED_CORS_HEADERS = [
  'Content-Range',
  'Accept-Ranges',
  'Content-Length',
  'ETag',
  'X-Stream-Strip-Mode',
  'X-Stream-Raw-Bytes',
  'X-Stream-Retained-Bytes',
  'X-Stream-Stripped-Bytes',
  'X-Stream-Stripped-Tracks',
].join(', ');

const FORBIDDEN_UPSTREAM_HEADER_NAMES = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

/**
 * Check whether a hostname points to a loopback, link-local, or private network address.
 * Blocked by default to prevent SSRF unless explicitly permitted by self-hosted configuration.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isPrivateOrLoopbackHost(hostname) {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // IPv4 literal check
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a > 255 || b > 255 || Number(ipv4[3]) > 255 || Number(ipv4[4]) > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6 literal check
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fe8') || host.startsWith('fe9') || host.startsWith('fea') || host.startsWith('feb')) return true;
    if (host.startsWith('fc') || host.startsWith('fd')) return true;
    if (host.startsWith('::ffff:')) {
      return isPrivateOrLoopbackHost(host.slice(7));
    }
  }
  return false;
}

/**
 * Parse comma-separated positive integer Matroska track numbers (e.g. "1,2,4").
 * @param {string | null | undefined} raw
 * @returns {number[] | undefined}
 */
export function parseKeepTracksParam(raw) {
  if (!raw || !raw.trim()) return undefined;
  const nums = raw
    .split(',')
    .map(part => Number(part.trim()))
    .filter(n => Number.isInteger(n) && n > 0 && n <= 255);
  return nums.length ? [...new Set(nums)] : undefined;
}

/**
 * Parse an explicit Cluster byte window query parameter `window=start-end` (closed byte interval).
 * @param {string | null} raw
 * @returns {{ start: number, end: number } | null}
 */
function parseWindowBounds(raw) {
  if (!raw) return null;
  const match = /^(\d+)-(\d+)$/.exec(raw.trim());
  if (!match) throw new Error('Invalid window parameter; expected start-end.');
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
    throw new Error('Invalid window byte bounds.');
  }
  return { start, end };
}

/**
 * @typedef {Object} ProxyEnv
 * @property {string} PROXY_SIGNING_SECRET
 * @property {string} [PROXY_SEALING_SECRET]
 * @property {string} [ALLOWED_ORIGINS] Comma-separated allowed browser origins, or "*" (default).
 * @property {string | boolean} [ALLOW_PRIVATE_UPSTREAM] Set "true" only in trusted LAN self-hosted setups.
 * @property {typeof fetch} [upstreamFetch] Optional custom fetch implementation for testing.
 * @property {() => number} [nowEpochSeconds] Optional clock injection for deterministic tests.
 */

/**
 * @param {Request} request
 * @param {ProxyEnv} env
 * @param {string | undefined} ticketBoundOrigin
 * @returns {Headers | null}
 */
function buildCorsHeaders(request, env, ticketBoundOrigin) {
  const reqOrigin = request.headers.get('Origin');
  const rawAllowed = (env.ALLOWED_ORIGINS ?? '*').trim();
  const headers = new Headers();
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Range, If-Range, X-Stream-Strip-Tracks');
  headers.set('Access-Control-Expose-Headers', EXPOSED_CORS_HEADERS);
  headers.set('Access-Control-Max-Age', '86400');

  if (ticketBoundOrigin) {
    if (reqOrigin && reqOrigin !== ticketBoundOrigin) return null;
    headers.set('Access-Control-Allow-Origin', ticketBoundOrigin);
    headers.set('Vary', 'Origin');
    return headers;
  }

  if (rawAllowed === '*') {
    headers.set('Access-Control-Allow-Origin', reqOrigin ?? '*');
    if (reqOrigin) headers.set('Vary', 'Origin');
    return headers;
  }

  const allowList = rawAllowed.split(',').map(s => s.trim()).filter(Boolean);
  if (reqOrigin) {
    if (!allowList.includes(reqOrigin)) return null;
    headers.set('Access-Control-Allow-Origin', reqOrigin);
    headers.set('Vary', 'Origin');
    return headers;
  }
  if (allowList[0]) {
    headers.set('Access-Control-Allow-Origin', allowList[0]);
    headers.set('Vary', 'Origin');
  }
  return headers;
}

/**
 * Create a pure WinterCG stateless `(request, env) => Promise<Response>` proxy handler.
 * Works identically on Cloudflare Workers, Node.js 24+, Bun, and Deno.
 */
export function createProxyFetchHandler() {
  /**
   * @param {Request} request
   * @param {ProxyEnv} env
   * @returns {Promise<Response>}
   */
  return async function handleProxyRequest(request, env) {
    const url = new URL(request.url);
    const corsPreflight = buildCorsHeaders(request, env, undefined);

    if (request.method === 'OPTIONS') {
      if (!corsPreflight) {
        return new Response('Forbidden Origin', { status: 403 });
      }
      return new Response(null, { status: 204, headers: corsPreflight });
    }

    if (url.pathname.endsWith('/health') || url.pathname === '/health') {
      const headers = corsPreflight ?? new Headers();
      headers.set('Content-Type', 'application/json; charset=utf-8');
      headers.set('Cache-Control', 'no-store');
      return new Response(JSON.stringify({ status: 'ok', runtime: 'wintercg' }), { status: 200, headers });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const headers = corsPreflight ?? new Headers();
      headers.set('Allow', 'GET, HEAD, OPTIONS');
      return new Response('Method Not Allowed', { status: 405, headers });
    }

    const signingSecret = env?.PROXY_SIGNING_SECRET;
    if (!signingSecret || signingSecret.length < 16) {
      return new Response('Proxy signing secret is not configured.', { status: 500 });
    }

    const rawTicket = url.searchParams.get('ticket') ?? '';
    if (!rawTicket) {
      return new Response('Missing signed ticket.', { status: 401, headers: corsPreflight ?? undefined });
    }

    let ticket;
    try {
      const now = env.nowEpochSeconds ? env.nowEpochSeconds() : Math.floor(Date.now() / 1000);
      ticket = await verifyProxyTicket(rawTicket, signingSecret, now);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Invalid ticket.';
      return new Response(msg, { status: 401, headers: corsPreflight ?? undefined });
    }

    const corsHeaders = buildCorsHeaders(request, env, ticket.origin);
    if (!corsHeaders) {
      return new Response('Origin rejected by proxy policy.', { status: 403 });
    }

    let upstreamUrl;
    try {
      upstreamUrl = new URL(ticket.url);
    } catch {
      return new Response('Invalid upstream URL.', { status: 400, headers: corsHeaders });
    }
    if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
      return new Response('Unsupported upstream URL protocol.', { status: 400, headers: corsHeaders });
    }

    const allowPrivate = env.ALLOW_PRIVATE_UPSTREAM === true || env.ALLOW_PRIVATE_UPSTREAM === 'true';
    if (!allowPrivate && isPrivateOrLoopbackHost(upstreamUrl.hostname)) {
      return new Response('Upstream private network host blocked by SSRF policy.', { status: 403, headers: corsHeaders });
    }

    const upstreamHeaders = new Headers();
    if (ticket.sealedHeaders) {
      try {
        const unsealed = await unsealUpstreamHeaders(
          ticket.sealedHeaders,
          env.PROXY_SEALING_SECRET || signingSecret,
        );
        for (const [k, v] of Object.entries(unsealed)) {
          if (!FORBIDDEN_UPSTREAM_HEADER_NAMES.has(k.toLowerCase())) {
            upstreamHeaders.set(k, v);
          }
        }
      } catch {
        return new Response('Failed to unseal upstream headers.', { status: 401, headers: corsHeaders });
      }
    }

    let windowBounds = null;
    try {
      windowBounds = parseWindowBounds(url.searchParams.get('window'));
    } catch (error) {
      return new Response(error instanceof Error ? error.message : 'Invalid window.', { status: 400, headers: corsHeaders });
    }

    const clientRange = request.headers.get('Range');
    const clientIfRange = request.headers.get('If-Range');
    if (windowBounds) {
      upstreamHeaders.set('Range', `bytes=${windowBounds.start}-${windowBounds.end}`);
    } else if (clientRange) {
      upstreamHeaders.set('Range', clientRange);
      if (clientIfRange) upstreamHeaders.set('If-Range', clientIfRange);
    }

    // Dynamic track switching across Cues windows: allow query/header override only to select tracks
    // when stripping is enabled (or explicitly opted-in via query/header).
    const overrideKeepTracks =
      parseKeepTracksParam(url.searchParams.get('keepTracks'))
      ?? parseKeepTracksParam(request.headers.get('X-Stream-Strip-Tracks'));
    const stripDisabled = url.searchParams.get('strip') === '0';
    const effectiveKeepTracks = stripDisabled ? undefined : (overrideKeepTracks ?? ticket.keepTracks);

    const fetchImpl = env.upstreamFetch ?? fetch;
    /** @type {RequestInit & { cf?: Record<string, unknown> }} */
    const init = {
      method: request.method,
      headers: upstreamHeaders,
      redirect: 'follow',
      signal: request.signal,
      cf: { cacheEverything: false },
    };

    let upstreamRes;
    try {
      upstreamRes = await fetchImpl(upstreamUrl.href, init);
    } catch {
      return new Response('Upstream media origin unreachable.', { status: 502, headers: corsHeaders });
    }

    const outHeaders = new Headers(corsHeaders);
    for (const passHeader of ['Content-Type', 'Accept-Ranges', 'ETag', 'Last-Modified', 'Cache-Control']) {
      const val = upstreamRes.headers.get(passHeader);
      if (val) outHeaders.set(passHeader, val);
    }

    const stripMode = ticket.mode ?? 'redirect-proxy';
    const upstreamContentLength = upstreamRes.headers.get('Content-Length');
    const keepTracks =
      request.method === 'GET'
      && upstreamRes.ok
      && upstreamRes.body
      && effectiveKeepTracks
      && effectiveKeepTracks.length > 0
        ? effectiveKeepTracks
        : null;

    if (!keepTracks) {
      if (upstreamContentLength) outHeaders.set('Content-Length', upstreamContentLength);
      const upstreamContentRange = upstreamRes.headers.get('Content-Range');
      if (upstreamContentRange) outHeaders.set('Content-Range', upstreamContentRange);
      if (ticket.keepTracks?.length || overrideKeepTracks?.length) {
        outHeaders.set('X-Stream-Strip-Mode', stripMode);
      }
      return new Response(request.method === 'HEAD' ? null : upstreamRes.body, {
        status: upstreamRes.status,
        headers: outHeaders,
      });
    }

    // Streaming zero-copy EBML Cluster track stripping!
    outHeaders.set('X-Stream-Strip-Mode', stripMode);
    if (upstreamContentLength) {
      outHeaders.set('X-Stream-Raw-Bytes', upstreamContentLength);
    } else if (windowBounds) {
      outHeaders.set('X-Stream-Raw-Bytes', String(windowBounds.end - windowBounds.start + 1));
    }
    outHeaders.set('X-Stream-Keep-Tracks', keepTracks.join(','));
    if (!outHeaders.has('Content-Type')) {
      outHeaders.set('Content-Type', 'video/x-matroska');
    }

    // When `window=start-end` is used, emit HTTP 200 stream so standard fetch readers read to clean EOF
    // without interpreting a shrunk Content-Range length as premature truncation.
    const status = windowBounds ? 200 : upstreamRes.status;
    if (!windowBounds) {
      const cr = upstreamRes.headers.get('Content-Range');
      if (cr) outHeaders.set('Content-Range', cr);
    }

    const { stream } = createMatroskaStripStream({ keepTracks });
    const strippedBody = /** @type {ReadableStream<Uint8Array>} */ (upstreamRes.body).pipeThrough(stream);
    return new Response(strippedBody, {
      status,
      headers: outHeaders,
    });
  };
}
