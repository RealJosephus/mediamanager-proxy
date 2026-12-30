// @ts-check

import { byteRangeEnvelope, confirmsEndOfMedia, discardResponse, exactMediaBody, fetchForRequest, hasMediaTransform,
  isAmbiguousMediaType, isMediaErrorDocument, matchesMediaValidator, mediaModificationDate, mediaRangeLength, mediaResponseBody,
  singleByteRange } from './media-range.mjs';
import { multipartMediaBody } from './multipart-ranges.mjs';
import { stripMatroskaBody } from './ebml-strip.mjs';
import { validWindowLength } from './matroska-elements.mjs';
import { maxSelection, trackNumber } from './track-selection.mjs';
import { storageOriginId, unsealUpstreamHeaders, verifyProxyTicket } from './crypto-ticket.mjs';
import { issuerSuffix, issueProfileTicket, profileOriginAllowed, profileTicketAllowed } from './profile-tickets.mjs';

const EXPOSED_CORS_HEADERS = [
  'Content-Range',
  'Accept-Ranges',
  'Content-Length',
  'ETag',
  'Content-Encoding',
  'Last-Modified',
  'Date',
  'X-Stream-Strip-Mode',
  'X-Stream-Raw-Bytes',
  'X-Stream-Retained-Bytes',
  'X-Stream-Stripped-Bytes',
  'X-Stream-Stripped-Tracks',
  'X-Stream-Keep-Tracks',
  'X-Stream-Window-Range',
  'X-Stream-Window-Layout',
  'X-Stream-Source-ETag',
  'X-Stream-Source-Last-Modified',
  'X-Stream-Storage-Origin',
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
  'range',
  'if-range',
]);

/**
 * Check whether a hostname points to a loopback, link-local, or private network address.
 * Blocked by default to prevent SSRF unless explicitly permitted by self-hosted configuration.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isPrivateOrLoopbackHost(hostname) {
  // An absolute DNS name includes a final root dot. Use the same policy
  // for both spellings without changing the address or Host sent upstream.
  const host = hostname.trim().toLowerCase().replace(/\.$/u, '').replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // IPv4 literal check
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a > 255 || b > 255 || Number(ipv4[3]) > 255 || Number(ipv4[4]) > 255) return true;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6 literal check
  if (host.includes(':')) {
    // URL normalizes mapped IPv4 into hexadecimal hextets. Only global unicast
    // IPv6 literals are eligible under the public upstream policy.
    return !/^[23][\da-f]{3}:/u.test(host);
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
  const parts = raw.split(',').map(part => part.trim());
  if (parts.length > maxSelection || parts.some(part => !/^\d{1,10}$/u.test(part) || !trackNumber(Number(part)))) return;
  return [...new Set(parts.map(Number))];
}

/**
 * Parse an explicit Cluster byte window query parameter `window=start-end` (closed byte interval).
 * @param {string | null} raw
 * @returns {{ start: number, end: number } | null}
 */
function parseWindowBounds(raw) {
  if (raw === null) return null;
  const match = /^(\d+)-(\d+)$/.exec(raw.trim());
  if (!match) throw new Error('Invalid window parameter; expected start-end.');
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !validWindowLength(end - start + 1)) {
    throw new Error('Invalid window byte bounds.');
  }
  return { start, end };
}

/**
 * @typedef {Object} ProxyEnv
 * @property {string} PROXY_SIGNING_SECRET
 * @property {string} [PROXY_SEALING_SECRET]
 * @property {string} [CLIENT_PROXY_PUBLIC_URL] Operator's public stream base URL.
 * @property {string} [CLIENT_PROXY_PROFILES] JSON array of { source, userId, revision } grants.
 * @property {string} [ALLOWED_ORIGINS] Comma-separated allowed browser origins, or "*" (default).
 * @property {string | boolean} [ALLOW_PRIVATE_UPSTREAM] Set "true" only in trusted LAN self-hosted setups.
 * @property {typeof fetch} [upstreamFetch] Optional custom fetch implementation for testing.
 * @property {() => number} [nowEpochSeconds] Optional clock injection for deterministic tests.
 */

// Error responses can be cacheable too, including a storage 404 while a
// recording is finishing. Keep them private even when no Origin was sent.
function privateHeaders() {
  return new Headers({ 'Cache-Control': 'private, no-store', Vary: 'Origin' });
}

/**
 * @param {Request} request
 * @param {ProxyEnv} env
 * @param {string | undefined} ticketBoundOrigin
 * @returns {Headers | null}
 */
function buildCorsHeaders(request, env, ticketBoundOrigin) {
  const reqOrigin = request.headers.get('Origin');
  const rawAllowed = (env.ALLOWED_ORIGINS ?? '*').trim();
  const headers = privateHeaders();
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Range, If-Range, X-Stream-Strip-Tracks');
  headers.set('Access-Control-Expose-Headers', EXPOSED_CORS_HEADERS);
  headers.set('Access-Control-Max-Age', '86400');

  if (ticketBoundOrigin) {
    if (rawAllowed !== '*' && !rawAllowed.split(',').some(origin => origin.trim() === ticketBoundOrigin)) return null;
    if (reqOrigin && reqOrigin !== ticketBoundOrigin) return null;
    headers.set('Access-Control-Allow-Origin', ticketBoundOrigin);
    return headers;
  }

  if (rawAllowed === '*') {
    headers.set('Access-Control-Allow-Origin', reqOrigin ?? '*');
    return headers;
  }

  const allowList = rawAllowed.split(',').map(s => s.trim()).filter(Boolean);
  if (reqOrigin) {
    if (!allowList.includes(reqOrigin)) return null;
    headers.set('Access-Control-Allow-Origin', reqOrigin);
    return headers;
  }
  if (allowList[0]) {
    headers.set('Access-Control-Allow-Origin', allowList[0]);
  }
  return headers;
}

/** @param {URL} url @param {ProxyEnv} env */
function allowedUpstream(url, env) {
  const allowPrivate = env.ALLOW_PRIVATE_UPSTREAM;
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
    && (allowPrivate === true || allowPrivate === 'true' || !isPrivateOrLoopbackHost(url.hostname));
}

/**
 * Validate each redirect before fetching it and restrict sealed headers to their original origin.
 * @param {typeof fetch} fetchImpl @param {URL} initial @param {Pick<Request, 'method' | 'signal'>} request
 * @param {Headers} headers @param {ProxyEnv} env @param {boolean} noRedirect
 */
async function fetchUpstream(fetchImpl, initial, request, headers, env, noRedirect) {
  let url = initial, forward = headers;
  for (let hop = 0; hop <= 5; hop++) {
    // Cancelling a response reader can start an asynchronous drain. Stop that
    // origin request too, without consuming the next hop's cancellation signal.
    const transport = new AbortController();
    // Two accounts can use the same origin URL with different sealed
    // credentials. A cached representation cannot establish permission.
    const response = await fetchForRequest(fetchImpl, url.href, {
      method: request.method, headers: forward, redirect: 'manual', credentials: 'omit', cache: 'no-store',
      signal: AbortSignal.any([request.signal, transport.signal]),
    });
    const discard = () => {
      transport.abort();
      discardResponse(response);
    };
    if (response.redirected) {
      discard();
      throw new Error('The upstream transport followed an unverified redirect.');
    }
    const location = response.headers.get('Location');
    if (noRedirect || !location || ![301, 302, 303, 307, 308].includes(response.status))
      return { response, transport, discard, storageOrigin: url.origin };
    discard();
    const next = new URL(location, url);
    if (!allowedUpstream(next, env) || url.protocol === 'https:' && next.protocol !== 'https:') {
      throw new Error('Rejected upstream redirect.');
    }
    if (next.origin !== url.origin) {
      forward = new Headers([...forward].filter(([key]) => ['range', 'if-range', 'accept-encoding'].includes(key)));
    }
    url = next;
  }
  throw new Error('Upstream redirect limit exceeded.');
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
    if (url.pathname.endsWith('/' + issuerSuffix)) {
      if (!env.CLIENT_PROXY_PROFILES || !env.CLIENT_PROXY_PUBLIC_URL) return new Response(null, { status: 404, headers: privateHeaders() });
      if (!corsPreflight || !profileOriginAllowed(env, request.headers.get('Origin'))) return new Response(null, { status: 403, headers: privateHeaders() });
      corsPreflight.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
      corsPreflight.set('Access-Control-Allow-Headers', 'Content-Type, X-Emby-Token');
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsPreflight });
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: corsPreflight });
      if (!env.PROXY_SIGNING_SECRET || env.PROXY_SIGNING_SECRET.length < 16) return new Response(null, { status: 503, headers: corsPreflight });
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 10000);
      try {
        const signal = AbortSignal.any([request.signal, deadline.signal]);
        return await issueProfileTicket(request, env, corsPreflight, source => allowedUpstream(source, env), signal);
      } finally { clearTimeout(timer); }
    }

    if (request.method === 'OPTIONS') {
      if (!corsPreflight) {
        return new Response('Forbidden Origin', { status: 403, headers: privateHeaders() });
      }
      return new Response(null, { status: 204, headers: corsPreflight });
    }

    const health = url.pathname.endsWith('/health');
    if (health && !url.searchParams.has('ticket')) {
      const headers = corsPreflight ?? privateHeaders();
      headers.set('Content-Type', 'application/json; charset=utf-8');
      headers.set('Cache-Control', 'no-store');
      return new Response(JSON.stringify({ status: 'ok', runtime: 'wintercg' }), { status: 200, headers });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const headers = corsPreflight ?? privateHeaders();
      headers.set('Allow', 'GET, HEAD, OPTIONS');
      return new Response('Method Not Allowed', { status: 405, headers });
    }

    const signingSecret = env?.PROXY_SIGNING_SECRET;
    if (!signingSecret || signingSecret.length < 16) {
      return new Response('Proxy signing secret is not configured.', { status: 500, headers: privateHeaders() });
    }

    const rawTicket = url.searchParams.get('ticket') ?? '';
    if (!rawTicket) {
      return new Response('Missing signed ticket.', { status: 401, headers: corsPreflight ?? privateHeaders() });
    }
    if (url.searchParams.getAll('ticket').length !== 1) {
      return new Response('Ambiguous signed ticket.', { status: 400, headers: corsPreflight ?? privateHeaders() });
    }

    let ticket;
    try {
      const now = env.nowEpochSeconds ? env.nowEpochSeconds() : Math.floor(Date.now() / 1000);
      ticket = await verifyProxyTicket(rawTicket, signingSecret, now, env.PROXY_SEALING_SECRET || signingSecret);
    } catch (error) {
      const msg = error instanceof Error && error.name === 'Error' ? error.message : 'Invalid ticket.';
      return new Response(msg, { status: 401, headers: corsPreflight ?? privateHeaders() });
    }

    // Delivery checks use the same signed and sealed tickets as media, with a
    // reserved destination that never reaches the network or returns a media URL.
    const probe = /^https:\/\/check\.mediamanager\.invalid\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u.exec(ticket.url);
    if (health || probe) {
      if (!health || !probe || ticket.mode !== 'server-proxy' || ticket.profileGrant || ticket.sealedHeaders) {
        return new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
      }
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store', 'X-Stream-Check': probe[1] } });
    }

    const corsHeaders = buildCorsHeaders(request, env, ticket.origin);
    if (!corsHeaders) {
      return new Response('Origin rejected by proxy policy.', { status: 403, headers: privateHeaders() });
    }
    let upstreamUrl;
    try {
      upstreamUrl = new URL(ticket.url);
    } catch {
      return new Response('Invalid upstream URL.', { status: 400, headers: corsHeaders });
    }
    if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:' || upstreamUrl.username || upstreamUrl.password) {
      return new Response('Unsupported upstream URL protocol.', { status: 400, headers: corsHeaders });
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

    // An embedded listener can reload approvals while it is unsealing
    // storage headers. Check the current policy before opening the read.
    if (ticket.profileGrant && !profileTicketAllowed(request, env, ticket)) {
      return new Response(null, { status: 403, headers: corsHeaders });
    }
    if (!allowedUpstream(upstreamUrl, env)) {
      return new Response('Upstream private network host blocked by SSRF policy.', { status: 403, headers: corsHeaders });
    }

    let windowBounds = null;
    try {
      windowBounds = parseWindowBounds(url.searchParams.get('window'));
    } catch (error) {
      return new Response(error instanceof Error ? error.message : 'Invalid window.', { status: 400, headers: corsHeaders });
    }

    const clientRange = request.headers.get('Range');
    const clientIfRange = request.headers.get('If-Range');
    const queryTracks = url.searchParams.get('keepTracks');
    const headerTracks = request.headers.get('X-Stream-Strip-Tracks');
    const override = queryTracks ?? headerTracks;
    const overrideKeepTracks = parseKeepTracksParam(override);
    const strip = url.searchParams.get('strip');
    const effectiveKeepTracks = strip === '0' ? undefined : (overrideKeepTracks ?? ticket.keepTracks);
    const layout = url.searchParams.get('layout');
    const scope = ticket.mediaScope;
    if (scope && (override !== null || strip !== null || (scope === 'raw'
      ? windowBounds !== null || layout !== null
      : request.method !== scope.method || windowBounds?.start !== scope.start || windowBounds.end !== scope.end
        || layout !== (scope.layout ?? null)))) {
      return new Response('Selection outside the signed media scope.', { status: 400, headers: corsHeaders });
    }
    // A window describes one transformed Cluster. Never reinterpret a malformed
    // selection as the ticket default, a raw range or a full-file download.
    if (['window', 'layout', 'keepTracks', 'strip'].some(key => url.searchParams.getAll(key).length > 1)
      || queryTracks !== null && headerTracks !== null
      || override !== null && !overrideKeepTracks
      || strip !== null && strip !== '0' && strip !== '1'
      || layout !== null && (layout !== 'sparse' || !windowBounds)
      || windowBounds && (clientRange !== null || !effectiveKeepTracks?.length)) {
      return new Response('Invalid Cluster selection.', { status: 400, headers: corsHeaders });
    }
    let bounds = windowBounds;
    if (ticket.profileGrant) {
      // Bound the amount of data an individual read can consume after revocation.
      const match = /^bytes=(\d+)-(\d+)$/u.exec(clientRange ?? '');
      if (!bounds && match) bounds = { start: Number(match[1]), end: Number(match[2]) };
      if (!bounds || !Number.isSafeInteger(bounds.start) || !Number.isSafeInteger(bounds.end)
        || bounds.end < bounds.start || bounds.end - bounds.start >= 8 * 1024 * 1024
        || windowBounds && !overrideKeepTracks) return new Response(null, { status: 400, headers: corsHeaders });
    }
    upstreamHeaders.set('Accept-Encoding', 'identity');
    if (windowBounds) {
      upstreamHeaders.set('Range', `bytes=${windowBounds.start}-${windowBounds.end}`);
    } else if (clientRange) {
      upstreamHeaders.set('Range', clientRange);
    }
    if (clientIfRange && (windowBounds || clientRange)) upstreamHeaders.set('If-Range', clientIfRange);

    const fetchImpl = env.upstreamFetch ?? fetch;
    // Redirects share a single opening budget. Keep the downstream signal
    // attached after headers, but never apply that deadline to playback.
    const opening = new AbortController();
    const signal = AbortSignal.any([request.signal, opening.signal]);
    const timer = setTimeout(() => opening.abort(), 10000);
    let upstream;
    try {
      upstream = await fetchUpstream(fetchImpl, upstreamUrl, { method: request.method, signal },
        upstreamHeaders, env, !!ticket.profileGrant || typeof scope === 'object' && !!scope.noRedirect);
    } catch {
      return new Response('Upstream media origin unreachable.', { status: opening.signal.aborted ? 504 : 502, headers: corsHeaders });
    } finally { clearTimeout(timer); }

    const { response: upstreamRes, transport, discard } = upstream;
    const outHeaders = new Headers(corsHeaders);
    // A rotating VFS link can hide a change of storage host behind a
    // single relay URL. Keep the route distinct from the file validators.
    // Never trust a marker supplied by the storage host itself.
    if ([200, 206, 416].includes(upstreamRes.status)) {
      try {
        outHeaders.set('X-Stream-Storage-Origin', await storageOriginId(upstream.storageOrigin, signingSecret));
        request.signal.throwIfAborted();
      } catch {
        discard();
        return new Response(null, { status: 502, headers: corsHeaders });
      }
    }
    for (const passHeader of ['Content-Type', 'Accept-Ranges', 'ETag', 'Last-Modified']) {
      const val = upstreamRes.headers.get(passHeader);
      if (val) outHeaders.set(passHeader, val);
    }

    const stripMode = ticket.mode ?? 'redirect-proxy';
    outHeaders.set('X-Stream-Strip-Mode', stripMode);
    // Date and Last-Modified describe the same origin clock. A later relay
    // clock could make a recent edit look old enough for an If-Range retry.
    const sourceDate = mediaModificationDate(upstreamRes.headers.get('Date'));
    if (sourceDate) outHeaders.set('Date', sourceDate);
    const contentRange = upstreamRes.headers.get('Content-Range');
    const requested = singleByteRange(upstreamHeaders.get('Range'), contentRange);
    if (upstreamRes.status === 416) {
      // Upstream error documents can include private storage details. Keep only the verified length.
      discard();
      if (windowBounds || hasMediaTransform(upstreamRes.headers) || !matchesMediaValidator(clientIfRange, upstreamRes.headers)
        || !confirmsEndOfMedia(requested, upstreamRes.headers))
        return new Response(null, { status: 502, headers: corsHeaders });
      outHeaders.set('Content-Range', /** @type {string} */ (contentRange));
      outHeaders.delete('Content-Type');
      outHeaders.delete('Content-Length');
      return new Response(null, { status: 416, headers: outHeaders });
    }
    // Storage error pages can echo a signed URL, a filesystem path or credentials.
    // Preserve the status for playback recovery, but never relay the document.
    const type = upstreamRes.headers.get('Content-Type');
    if (upstreamRes.status !== 206 && (ticket.profileGrant || upstreamRes.status !== 200)
      || hasMediaTransform(upstreamRes.headers) || isAmbiguousMediaType(type) || isMediaErrorDocument(type)) {
      discard();
      return new Response(null, { status: upstreamRes.status >= 400 ? upstreamRes.status : 502, headers: corsHeaders });
    }
    const lengthField = upstreamRes.headers.get('Content-Length');
    const declared = lengthField !== null && /^\d+$/u.test(lengthField) ? BigInt(lengthField) : undefined;
    if (lengthField !== null && declared === undefined
      || request.method !== 'HEAD' && !upstreamRes.body && declared !== 0n) {
      discard();
      return new Response(null, { status: 502, headers: corsHeaders });
    }
    if (upstreamRes.headers.has('Content-Encoding') && upstreamRes.headers.get('Content-Encoding')?.toLowerCase() !== 'identity') {
      discard();
      return new Response('Upstream media must use identity encoding.', { status: 502, headers: corsHeaders });
    }
    let rangeLength;
    const multipart = upstreamRes.status === 206 && !bounds && byteRangeEnvelope(clientRange, type);
    // A 200 response may be a replacement after an If-Range mismatch. It
    // still has to identify one file before we relay its version headers.
    if (multipart && declared === 0n || (upstreamRes.status === 200 || multipart)
      && !matchesMediaValidator(upstreamRes.status === 206 ? clientIfRange : null, upstreamRes.headers)) {
      discard();
      return new Response(null, { status: 502, headers: corsHeaders });
    }
    if ((upstreamRes.status === 206 && !multipart) || bounds && upstreamRes.ok) {
      rangeLength = mediaRangeLength(requested, clientIfRange, upstreamRes.headers,
        { exact: !!windowBounds, requireTotal: !!ticket.profileGrant || !!windowBounds });
      if (upstreamRes.status !== 206 || rangeLength === undefined || (request.method !== 'HEAD' && !upstreamRes.body)) {
        discard();
        return new Response('Upstream did not serve the requested byte window.', { status: 502, headers: corsHeaders });
      }
    } else if (contentRange !== null || !multipart && /^multipart\//iu.test(type ?? '')) {
      discard();
      return new Response('Unexpected upstream byte range.', { status: 502, headers: corsHeaders });
    }
    const keepTracks =
      upstreamRes.ok
      && (request.method === 'HEAD' || upstreamRes.body)
      && (windowBounds || !clientRange && upstreamRes.status === 200)
      && effectiveKeepTracks
      && effectiveKeepTracks.length > 0
        ? effectiveKeepTracks
        : null;

    // Both the player and the server compare the decimal byte count to
    // the selected window, even if the origin padded or omitted its length.
    const expected = rangeLength ?? declared;
    if (!keepTracks) {
      if (expected !== undefined) outHeaders.set('Content-Length', String(expected));
      if (contentRange) outHeaders.set('Content-Range', contentRange);
      outHeaders.set('X-Stream-Stripped-Bytes', '0');
      if (request.method === 'HEAD') discard();
      const source = request.method === 'HEAD' ? null : upstreamRes.body;
      const bytes = source && expected !== undefined ? exactMediaBody(source, expected) : source;
      const body = bytes && multipart ? multipartMediaBody(bytes, multipart, upstreamRes.headers) : bytes;
      return new Response(body && mediaResponseBody(body, request.signal, transport), {
        status: upstreamRes.status,
        headers: outHeaders,
      });
    }

    // Raw byte offsets and validators describe the upstream representation only.
    const sourceTag = outHeaders.get('ETag');
    if (windowBounds && sourceTag) outHeaders.set('X-Stream-Source-ETag', sourceTag);
    const modified = mediaModificationDate(outHeaders.get('Last-Modified'));
    if (windowBounds && modified) outHeaders.set('X-Stream-Source-Last-Modified', modified);
    outHeaders.delete('Accept-Ranges');
    outHeaders.delete('ETag');
    outHeaders.delete('Last-Modified');
    outHeaders.delete('Date');
    if (windowBounds && contentRange) outHeaders.set('X-Stream-Window-Range', contentRange);
    if (layout === 'sparse') outHeaders.set('X-Stream-Window-Layout', layout);
    if (expected !== undefined) outHeaders.set('X-Stream-Raw-Bytes', String(expected));
    outHeaders.set('X-Stream-Keep-Tracks', keepTracks.join(','));
    if (!outHeaders.has('Content-Type')) {
      outHeaders.set('Content-Type', 'video/x-matroska');
    }
    if (request.method === 'HEAD') {
      discard();
      return new Response(null, { status: 200, headers: outHeaders });
    }

    // The parser validates a window's exact extent. For an entire file, a
    // truncated response can still finish on a structurally valid Cluster.
    const raw = /** @type {ReadableStream<Uint8Array>} */ (upstreamRes.body);
    const input = !windowBounds && expected !== undefined ? exactMediaBody(raw, expected) : raw;
    const strippedBody = stripMatroskaBody(input, { keepTracks, preserveOffsets: layout === 'sparse',
      windowLength: windowBounds ? windowBounds.end - windowBounds.start + 1 : undefined });
    return new Response(mediaResponseBody(strippedBody, request.signal, transport), {
      status: 200,
      headers: outHeaders,
    });
  };
}
