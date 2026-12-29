// @ts-check

import { checkedTracks } from './track-selection.mjs';
import { validWindowLength } from './matroska-elements.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

/**
 * @param {string} text
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function fromBase64Url(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new Error('Invalid base64url token.');
  }
  const padded = text.replaceAll('-', '+').replaceAll('_', '/') + '==='.slice((text.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** @type {Map<string, Promise<CryptoKey>>} */
const hmacKeyCache = new Map();
/** @type {Map<string, Promise<CryptoKey>>} */
const aesKeyCache = new Map();

/**
 * @param {string} secret
 * @returns {Promise<CryptoKey>}
 */
function importHmacKey(secret) {
  if (!secret || secret.length < 16) {
    return Promise.reject(new Error('Proxy signing secret must be at least 16 characters.'));
  }
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    );
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}

/**
 * Keep the issuer's Emby identity session stable and separate from client-chosen device IDs.
 * @param {string} source
 * @param {string} token
 * @param {string} secret
 */
export async function profileSessionDeviceId(source, token, secret) {
  const key = await importHmacKey(secret);
  const input = encoder.encode(JSON.stringify(['emby-profile-session-v1', source, token]));
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, input));
  return toBase64Url(signature.subarray(0, 16));
}

/** A client can see the relay URL but not the final storage redirect.
 * Bind the origin independently of a rotating ticket, path or query.
 * @param {string} origin @param {string} secret */
export async function storageOriginId(origin, secret) {
  const key = await importHmacKey(secret);
  const input = encoder.encode(JSON.stringify(['media-storage-origin-v1', origin]));
  return toBase64Url(new Uint8Array(await crypto.subtle.sign('HMAC', key, input)));
}

/**
 * Derive a 256-bit AES-GCM key from an arbitrary sealing secret via SHA-256.
 * @param {string} secret
 * @returns {Promise<CryptoKey>}
 */
function importSealingKey(secret) {
  if (!secret || secret.length < 16) {
    return Promise.reject(new Error('Proxy sealing secret must be at least 16 characters.'));
  }
  let cached = aesKeyCache.get(secret);
  if (!cached) {
    cached = (async () => {
      const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`mediamanager-seal-v1:${secret}`));
      return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    })();
    aesKeyCache.set(secret, cached);
  }
  return cached;
}

/**
 * Seal sensitive upstream anti-hotlink headers (`Referer`, `User-Agent`, `Cookie`, `Authorization`, etc.)
 * with AES-256-GCM so browser clients never inspect raw upstream tokens or cookies.
 *
 * @param {Record<string, string>} headers
 * @param {string} sealingSecret
 * @returns {Promise<string>}
 */
export async function sealUpstreamHeaders(headers, sealingSecret) {
  const key = await importSealingKey(sealingSecret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const normalized = /** @type {Record<string, string>} */ ({});
  for (const [k, v] of Object.entries(headers)) {
    const trimmedKey = k.trim();
    if (!trimmedKey || typeof v !== 'string') continue;
    normalized[trimmedKey] = v;
  }
  const plaintext = encoder.encode(JSON.stringify(normalized));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext));
  const combined = new Uint8Array(12 + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(ciphertext, 12);
  return toBase64Url(combined);
}

/**
 * Decrypt AES-256-GCM sealed upstream headers.
 *
 * @param {string} sealedBlob
 * @param {string} sealingSecret
 * @returns {Promise<Record<string, string>>}
 */
export async function unsealUpstreamHeaders(sealedBlob, sealingSecret) {
  const key = await importSealingKey(sealingSecret);
  const combined = fromBase64Url(sealedBlob);
  if (combined.byteLength < 28) {
    throw new Error('Sealed header payload is truncated.');
  }
  const iv = combined.subarray(0, 12);
  const ciphertext = combined.subarray(12);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  const parsed = JSON.parse(decoder.decode(plaintext));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid sealed header dictionary.');
  }
  const out = /** @type {Record<string, string>} */ ({});
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof k === 'string' && typeof v === 'string') out[k] = v;
  }
  return out;
}

/** @typedef {{start: number, end: number, method: 'GET' | 'HEAD', layout?: 'sparse', noRedirect?: true}} ProxyWindow */

/** @param {'raw' | ProxyWindow | undefined} scope @param {number[] | undefined} tracks */
function checkedScope(scope, tracks) {
  if (scope === undefined || scope === 'raw' && tracks === undefined) return scope;
  if (!scope || typeof scope !== 'object' || !tracks?.length
    || !Number.isSafeInteger(scope.start) || scope.start < 0 || !Number.isSafeInteger(scope.end)
    || !validWindowLength(scope.end - scope.start + 1)
    || scope.method !== 'GET' && scope.method !== 'HEAD'
    || scope.layout !== undefined && scope.layout !== 'sparse'
    || scope.noRedirect !== undefined && scope.noRedirect !== true) {
    throw new Error('Invalid proxy media scope.');
  }
  const { start, end, method, layout, noRedirect } = scope;
  return { start, end, method, layout, noRedirect };
}

/**
 * @typedef {Object} ProxyTicketPayload
 * @property {string} url Upstream HTTP(S) media URL.
 * @property {number} exp Unix epoch timestamp in seconds when the ticket expires.
 * @property {string} [sealedUrl] Optional encrypted upstream URL for private query credentials.
 * @property {string} [profileGrant] Current operator grant, recovered only from the sealed URL.
 * @property {string} [sealedHeaders] Optional AES-256-GCM sealed anti-hotlink headers.
 * @property {number[]} [keepTracks] Optional 1-based Matroska track numbers to retain.
 * @property {'raw' | ProxyWindow} [mediaScope] Original bytes only or one immutable Cluster selection.
 * @property {'server-proxy' | 'redirect-proxy' | 'client-proxy'} [mode] Telemetry mode header value.
 * @property {string} [origin] Optional bound browser Origin restriction.
 */

/**
 * Sign a short-lived stateless proxy ticket with HMAC-SHA256.
 *
 * @param {ProxyTicketPayload} payload
 * @param {string} signingSecret
 * @returns {Promise<string>}
 */
export async function signProxyTicket(payload, signingSecret) {
  if (!payload || typeof payload.url !== 'string' || !/^https?:\/\//i.test(payload.url)) {
    throw new Error('Proxy ticket requires an http(s) upstream URL.');
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new Error('Proxy ticket requires a finite expiration timestamp.');
  }
  const key = await importHmacKey(signingSecret);
  const scope = checkedScope(payload.mediaScope, payload.keepTracks);
  const canonical = {
    // Older relays can still serve ordinary VFS ranges. They must reject a
    // single-window grant instead of treating its tracks as mutable defaults.
    v: typeof scope === 'object' ? 2 : 1,
    ...(scope === undefined ? {} : { scope }),
    ...(payload.sealedUrl ? { su: payload.sealedUrl } : { url: payload.url }),
    exp: Math.floor(payload.exp),
    ...(payload.sealedHeaders ? { sh: payload.sealedHeaders } : {}),
    ...(payload.keepTracks === undefined ? {} : { kt: checkedTracks(payload.keepTracks) }),
    ...(payload.mode ? { m: payload.mode } : {}),
    ...(payload.origin ? { o: payload.origin } : {}),
  };
  const bodyB64 = toBase64Url(encoder.encode(JSON.stringify(canonical)));
  const sigBytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(bodyB64)));
  return `${bodyB64}.${toBase64Url(sigBytes)}`;
}

/**
 * Verify a signed proxy ticket and return its validated payload.
 *
 * @param {string} token
 * @param {string} signingSecret
 * @param {number} [nowEpochSeconds]
 * @param {string} [sealingSecret]
 * @returns {Promise<ProxyTicketPayload>}
 */
export async function verifyProxyTicket(token, signingSecret, nowEpochSeconds = Math.floor(Date.now() / 1000), sealingSecret = signingSecret) {
  const dot = typeof token === 'string' ? token.indexOf('.') : -1;
  if (dot <= 0 || dot === token.length - 1 || token.indexOf('.', dot + 1) !== -1) {
    throw new Error('Malformed proxy ticket.');
  }
  const bodyB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const key = await importHmacKey(signingSecret);
  const valid = await crypto.subtle.verify('HMAC', key, fromBase64Url(sigB64), encoder.encode(bodyB64));
  if (!valid) {
    throw new Error('Invalid proxy ticket signature.');
  }
  const decoded = JSON.parse(decoder.decode(fromBase64Url(bodyB64)));
  if (!decoded || typeof decoded.exp !== 'number'
    || decoded.v !== (typeof decoded.scope === 'object' ? 2 : 1)) {
    throw new Error('Unsupported proxy ticket payload.');
  }
  if (!Number.isSafeInteger(decoded.exp) || decoded.exp <= nowEpochSeconds) {
    throw new Error('Expired proxy ticket.');
  }
  const sealed = typeof decoded.su === 'string' ? await unsealUpstreamHeaders(decoded.su, sealingSecret) : undefined;
  const url = sealed ? sealed.url : decoded.url;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('Invalid ticket upstream URL.');
  const keepTracks = decoded.kt === undefined ? undefined : checkedTracks(decoded.kt);
  return {
    url,
    exp: decoded.exp,
    profileGrant: sealed?.profileGrant,
    sealedHeaders: typeof decoded.sh === 'string' ? decoded.sh : undefined,
    keepTracks,
    mediaScope: checkedScope(decoded.scope, keepTracks),
    mode: decoded.m === 'server-proxy' || decoded.m === 'redirect-proxy' || decoded.m === 'client-proxy' ? decoded.m : undefined,
    origin: typeof decoded.o === 'string' ? decoded.o : undefined,
  };
}

/** A mount is a directory. Even an empty query or fragment moves an
 * appended slash out of its path and can send credentials to a parent
 * mount. Check the original spelling, preserving encoded path delimiters.
 * @param {unknown} value */
export function proxyMount(value) {
  if (typeof value !== 'string' || /[?#\\\s]/u.test(value)) throw Error('Invalid proxy mount.');
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('Invalid proxy mount.');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

/**
 * Build a ready-to-fetch signed proxy URL for `redirect-proxy`, `proxy-via-server`, or `client-proxy` flows.
 *
 * @param {{
 *   proxyBaseUrl: string,
 *   upstreamUrl: string,
 *   signingSecret: string,
 *   sealingSecret?: string,
 *   upstreamHeaders?: Record<string, string>,
 *   sealUpstreamUrl?: boolean,
 *   profileGrant?: string,
 *   keepTracks?: number[],
 *   mediaScope?: 'raw' | ProxyWindow,
 *   ttlSeconds?: number,
 *   nowEpochSeconds?: number,
 *   mode?: 'server-proxy' | 'redirect-proxy' | 'client-proxy',
 *   origin?: string,
 * }} input
 * @returns {Promise<string>}
 */
export async function buildSignedProxyUrl(input) {
  const base = proxyMount(input.proxyBaseUrl);
  const now = input.nowEpochSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = input.ttlSeconds ?? 900;
  const sealSecret = input.sealingSecret ?? input.signingSecret;
  let sealedHeaders;
  if (input.upstreamHeaders && Object.keys(input.upstreamHeaders).length > 0) {
    sealedHeaders = await sealUpstreamHeaders(input.upstreamHeaders, sealSecret);
  }
  const ticket = await signProxyTicket({
    url: input.upstreamUrl,
    exp: now + ttl,
    sealedHeaders,
    sealedUrl: input.sealUpstreamUrl || input.profileGrant ? await sealUpstreamHeaders({
      url: input.upstreamUrl, ...(input.profileGrant ? { profileGrant: input.profileGrant } : {}),
    }, sealSecret) : undefined,
    keepTracks: input.keepTracks,
    mediaScope: input.mediaScope,
    mode: input.mode ?? 'redirect-proxy',
    origin: input.origin,
  }, input.signingSecret);

  const target = new URL('stream', base);
  target.searchParams.set('ticket', ticket);
  if (input.mediaScope && input.mediaScope !== 'raw') {
    target.searchParams.set('window', `${input.mediaScope.start}-${input.mediaScope.end}`);
    if (input.mediaScope.layout) target.searchParams.set('layout', input.mediaScope.layout);
  }
  return target.href;
}
