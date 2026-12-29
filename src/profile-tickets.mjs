// @ts-check
import { buildSignedProxyUrl, profileSessionDeviceId } from './crypto-ticket.mjs';
import { discardResponse, fetchForRequest, requestBody } from './media-range.mjs';

export const issuerSuffix = 'mediamanager-proxy/tickets';
const ttlSeconds = 300;
const identifier = /^[\w-]{1,128}$/u;
// Keep in sync with the bundled native playback profiles. Only media reads use these values.
const playerAgents = {
  emby: 'Emby/3.5.82 (Linux;Android 13) AndroidXMedia3/1.11.1',
  jellyfin: 'Jellyfin for Android/2.7.3 (Linux;Android 13) AndroidXMedia3/1.8.0',
};
/** @typedef {import('./proxy-handler.mjs').ProxyEnv} Env */
/** @typedef {{ source: string, userId: string, revision: string, kind?: 'jellyfin' | 'emby' }} Profile */
/** @typedef {{Type?: string, Index?: number, Codec?: string, IsAttachedPic?: boolean, IsEncrypted?: boolean, IsExternal?: boolean}} MediaStream */
/**
 * @typedef {{
 *   Id?: string, Type?: string | number, SupportsDirectPlay?: boolean, RequiresOpening?: boolean, RequiresClosing?: boolean,
 *   IsInfiniteStream?: boolean, LiveStreamId?: string, IsPlaceHolder?: boolean, IsPlaceholder?: boolean,
 *   IsEncrypted?: boolean, DrmInfos?: unknown[], Container?: string, MediaStreams?: MediaStream[]
 * }} MediaSource
 */

/** Match the source plugins' uniqueness check without rewriting opaque
 * source IDs or changing the exact edition requested from the server.
 * @param {unknown} id */
function editionKey(id) {
  return typeof id === 'string' && /^(?:[a-f\d]{32}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/iu.test(id)
    ? id.replaceAll('-', '').toLowerCase() : id;
}

/** A tuner can already be open when PlaybackInfo is rechecked. Only its
 * owning session can close it or follow a growing recording. Jellyfin's
 * Grouping value (1) can be a real linked file, Placeholder (2) cannot.
 * @param {MediaSource} source */
function finiteEdition(source) {
  const type = String(source.Type ?? '').trim().toLowerCase();
  return source.SupportsDirectPlay === true && !source.RequiresOpening && !source.RequiresClosing
    && !source.LiveStreamId && !source.IsInfiniteStream && !source.IsPlaceHolder && !source.IsPlaceholder
    && type !== 'placeholder' && type !== '2';
}

/** Jellyfin can report "mkv,webm" and FFprobe can report
 * "matroska,webm". WebM on its own does not select Matroska windows.
 * @param {unknown} value */
function matroskaContainer(value) {
  return typeof value === 'string' && value.toLowerCase().split(',').some(name => /^(?:mkv|matroska)$/u.test(name.trim()));
}

/** The server can omit codec details in the permission response. When
 * present, they must still fit the player's selected decoder.
 * @param {MediaStream | undefined} stream @param {string} supported */
function matchesCodec(stream, supported) {
  return !!stream && (stream.Codec === undefined || typeof stream.Codec === 'string' && !!stream.Codec
    && supported.toLowerCase().split(',').includes(stream.Codec.toLowerCase()));
}

/** HTTPS in production; HTTP loopback also supports a local installation. @param {unknown} value */
function baseUrl(value) {
  if (typeof value !== 'string') throw Error();
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    || url.username || url.password || url.search || url.hash) throw Error();
  return url.href.replace(/\/*$/, '/');
}

/** Read the current operator configuration for issuance AND redemption. @param {Env} env */
function configuration(env) {
  const stream = new URL('stream', baseUrl(env.CLIENT_PROXY_PUBLIC_URL));
  const rows = JSON.parse(env.CLIENT_PROXY_PROFILES ?? '[]');
  if (!Array.isArray(rows)) throw Error();
  /** @type {Profile[]} */
  const profiles = rows.map(row => {
    if (typeof row?.userId !== 'string' || !identifier.test(row.userId) || /^0+$/u.test(row.userId.replaceAll('-', ''))
      || typeof row.revision !== 'string' || !identifier.test(row.revision)
      || (row.kind !== undefined && row.kind !== 'jellyfin' && row.kind !== 'emby')) throw Error();
    return { source: baseUrl(row.source), userId: row.userId, revision: row.revision, kind: row.kind };
  });
  return { stream, profiles };
}

/** @param {Profile} profile */
function grant(profile) {
  const claims = [profile.source, profile.userId, profile.revision];
  if (profile.kind === 'emby') claims.push(profile.kind);
  return JSON.stringify(claims);
}

/** @param {Env} env @param {string | null | undefined} origin */
export function profileOriginAllowed(env, origin) {
  if (!origin || origin === 'null' || origin === '*') return false;
  return (env.ALLOWED_ORIGINS ?? '').split(',').some(entry => entry.trim() === origin);
}

/** @param {Request} request @param {Env} env @param {import('./crypto-ticket.mjs').ProxyTicketPayload} ticket */
export function profileTicketAllowed(request, env, ticket) {
  try {
    const url = new URL(request.url);
    const { stream, profiles } = configuration(env);
    // Same-origin browser GETs can omit Origin. Cross-origin window reads use CORS.
    if ((request.headers.get('Origin') ?? stream.origin) !== ticket.origin) return false;
    return url.host === stream.host && url.pathname === stream.pathname && profileOriginAllowed(env, ticket.origin)
      && profiles.some(profile => grant(profile) === ticket.profileGrant && ticket.url.startsWith(profile.source));
  } catch { return false; }
}

// A fetch implementation can ignore the signal after delivering headers. The
// same deadline must cover split and chunked bodies, including stale replies.
/** @param {Request | Response} message @param {AbortSignal} signal @param {number} limit */
async function readJson(message, signal, limit) {
  if (!message.body) throw Error();
  const reader = requestBody(message.body, signal).getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, json = '';
  try {
    // Fetch reports the wire length even when it decodes JSON for us.
    // Always count decoded bytes, and check the wire extent for identity.
    const length = (message.headers.get('Content-Encoding') ?? 'identity').toLowerCase() === 'identity'
      ? message.headers.get('Content-Length') : null;
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) > limit)) throw Error();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit || length !== null && bytes > Number(length)) throw Error();
      json += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    if (length !== null && bytes !== Number(length)) throw Error();
    return JSON.parse(json + decoder.decode());
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

class ProfileDenied extends Error {
  /** @param {number} status */
  constructor(status) {
    super();
    this.status = status;
  }
}

/** @param {Request} request @param {AbortSignal} signal */
async function readSelection(request, signal) {
  if (!request.headers.get('Content-Type')?.match(/^application\/json(?:;|$)/i)) throw Error();
  const data = await readJson(request, signal, 8192);
  for (const id of [data.userId, data.itemId, data.mediaSourceId, data.playSessionId, data.deviceId]) {
    if (typeof id !== 'string' || !identifier.test(id)) throw Error();
  }
  const { Container, VideoCodec, AudioCodec } = data.directPlayProfile;
  if (![Container, VideoCodec, AudioCodec].every(s => typeof s === 'string' && /^[\w,.-]{1,512}$/u.test(s)) || !matroskaContainer(Container)
    || !Number.isSafeInteger(data.audioStreamIndex) || data.audioStreamIndex < 0) throw Error();
  // The decoder maps a source index to a Matroska track by its ordinal
  // among embedded audio streams. A single matching index is insufficient.
  const indices = data.audioStreamIndices;
  if (!Array.isArray(indices) || indices.length < 2 || !indices.includes(data.audioStreamIndex)
    || indices.some((value, i) => !Number.isSafeInteger(value) || value < 0 || (i > 0 && value <= indices[i - 1]))) throw Error();
  return { userId: String(data.userId), itemId: String(data.itemId), mediaSourceId: String(data.mediaSourceId),
    playSessionId: String(data.playSessionId), deviceId: String(data.deviceId), audioStreamIndex: Number(data.audioStreamIndex),
    audioStreamIndices: indices.map(Number),
    directPlayProfile: { Type: 'Video', Container, VideoCodec, AudioCodec } };
}

/** @param {Request} request @param {Env} env @param {Headers} headers @param {(url: URL) => boolean} allowedSource
 * @param {AbortSignal} signal */
export async function issueProfileTicket(request, env, headers, allowedSource, signal) {
  const reject = (/** @type {number} */ status) => new Response(null, { status, headers });
  const origin = request.headers.get('Origin');
  headers.set('Cache-Control', 'private, no-store');
  if (!origin || !profileOriginAllowed(env, origin)) return reject(403);
  const token = request.headers.get('X-Emby-Token');
  if (!token || !/^[\w.-]{1,2048}$/u.test(token)) return reject(401);
  let config;
  try { config = configuration(env); } catch { return reject(503); }
  let selected;
  try { selected = await readSelection(request, signal); } catch { return reject(signal.aborted ? 408 : 400); }
  const url = new URL(request.url);
  // Match a configured virtual host and mount. Never select an upstream URL from a body or forwarded header.
  const profile = config.profiles.find(row => {
    const issuer = new URL(issuerSuffix, row.source);
    return row.userId === selected.userId && issuer.host === url.host && issuer.pathname === url.pathname;
  });
  if (!profile || !allowedSource(new URL(profile.source))) return reject(403);
  const currentGrant = grant(profile), streamUrl = config.stream.href;
  function stillApproved() {
    const current = configuration(env);
    return profileOriginAllowed(env, origin) && current.stream.href === streamUrl
      && current.profiles.some(row => grant(row) === currentGrant);
  }
  const fetchImpl = env.upstreamFetch ?? fetch;
  const auth = {
    Authorization: `MediaBrowser Client="MediaManager Proxy", DeviceId="${selected.deviceId}", Token="${token}"`,
    'X-Emby-Token': token,
  };
  // A ticket renews an existing login and playback decision. A partial
  // document can contain valid JSON without the entire policy or track list.
  /** @param {URL} url @param {RequestInit} [init] */
  async function check(url, init) {
    if (!stillApproved()) throw new ProfileDenied(403);
    const transport = new AbortController();
    const lifetime = AbortSignal.any([signal, transport.signal]);
    try {
      const response = await fetchForRequest(fetchImpl, url, {
        headers: auth, ...init, redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: lifetime,
      });
      if (response.status !== 200 || response.redirected || response.headers.has('Content-Range')) {
        discardResponse(response);
        throw new ProfileDenied(response.status === 401 ? 401 : 403);
      }
      return await readJson(response, lifetime, 8 * 1024 * 1024);
    } catch (reason) {
      transport.abort();
      throw reason;
    }
  }
  try {
    let userPath = 'Users/Me';
    if (profile.kind === 'emby') {
      // Emby identifies the authenticated account on its session record. Look up an
      // issuer-owned device derived from this token instead of trusting a client device ID.
      const device = await profileSessionDeviceId(profile.source, token, env.PROXY_SIGNING_SECRET);
      const sessionsUrl = new URL('Sessions', profile.source);
      sessionsUrl.searchParams.set('DeviceId', device);
      const rows = await check(sessionsUrl, { headers: {
        'X-Emby-Token': token,
        'X-Emby-Authorization': `MediaBrowser Client="MediaManager Proxy", Device="MediaManager Proxy", DeviceId="${device}", Version="1"`,
      } });
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.DeviceId !== device
        || rows[0]?.Client !== 'MediaManager Proxy' || rows[0]?.UserId !== profile.userId) return reject(403);
      userPath = 'Users/' + profile.userId;
    }
    const user = await check(new URL(userPath, profile.source));
    if (user.Id !== profile.userId || user.Policy?.IsDisabled || user.Policy?.EnableMediaPlayback !== true
      || user.Policy.EnableRemoteAccess === false) return reject(403);
    // Check this edition from the proxy egress with the player's actual direct-play profile.
    // Request a playback decision so account and subscription limits apply. Keep tuners and transcodes closed.
    const info = new URL('Items/' + selected.itemId + '/PlaybackInfo', profile.source);
    info.search = new URLSearchParams({ UserId: profile.userId, MediaSourceId: selected.mediaSourceId,
      IsPlayback: 'true', AutoOpenLiveStream: 'false', EnableDirectPlay: 'true', EnableDirectStream: 'false',
      EnableTranscoding: 'false', AudioStreamIndex: String(selected.audioStreamIndex) }).toString();
    /** @type {{ErrorCode?: string, MediaSources?: MediaSource[]}} */
    const result = await check(info, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ DeviceProfile: { DirectPlayProfiles: [selected.directPlayProfile] } }) });
    if (!Array.isArray(result?.MediaSources)) return reject(403);
    const key = editionKey(selected.mediaSourceId);
    // A placeholder with the same ID still makes the static URL ambiguous.
    const matches = result.MediaSources.filter(row => editionKey(row?.Id) === key);
    if (matches.length !== 1 || matches[0].Id !== selected.mediaSourceId) return reject(403);
    const [source] = matches;
    if (result.ErrorCode || !finiteEdition(source) || source.IsEncrypted || source.DrmInfos?.length
      || !matroskaContainer(source.Container)) return reject(403);
    const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : [];
    if (streams.some(s => !s || typeof s.Type !== 'string')) return reject(403);
    const audio = streams.filter(s => s.Type === 'Audio' && !s.IsExternal);
    if (audio.some(s => !Number.isSafeInteger(s.Index))) return reject(403);
    const audioStreamIndices = audio.map(s => Number(s.Index)).sort((a, b) => a - b);
    const embedded = new Set(audioStreamIndices);
    const video = streams.find(s => s.Type === 'Video' && !s.IsExternal && !s.IsAttachedPic);
    const chosen = audio.find(s => s.Index === selected.audioStreamIndex);
    if (streams.some(s => s.IsEncrypted) || !matchesCodec(video, selected.directPlayProfile.VideoCodec)
      || !matchesCodec(chosen, selected.directPlayProfile.AudioCodec)
      || streams.some(s => (s.IsExternal || s.Type !== 'Audio') && s.Index !== undefined && embedded.has(s.Index))
      || audioStreamIndices.length !== selected.audioStreamIndices.length
      || audioStreamIndices.some((index, i) => index !== selected.audioStreamIndices[i])) return reject(403);

    const media = new URL('Videos/' + selected.itemId + '/stream', profile.source);
    media.search = new URLSearchParams({ Static: 'true', MediaSourceId: selected.mediaSourceId,
      DeviceId: selected.deviceId, PlaySessionId: selected.playSessionId }).toString();
    const now = env.nowEpochSeconds?.() ?? Math.floor(Date.now() / 1000);
    signal.throwIfAborted();
    if (!stillApproved()) return reject(403);
    const endpoint = await buildSignedProxyUrl({ proxyBaseUrl: new URL('.', config.stream).href, upstreamUrl: media.href,
      upstreamHeaders: { ...auth, 'User-Agent': playerAgents[profile.kind ?? 'jellyfin'] },
      profileGrant: currentGrant, mode: 'client-proxy', origin, nowEpochSeconds: now, ttlSeconds,
      signingSecret: env.PROXY_SIGNING_SECRET, sealingSecret: env.PROXY_SEALING_SECRET });
    signal.throwIfAborted();
    if (!stillApproved()) return reject(403);
    return Response.json({ endpoint, audioStreamIndices, expiresAtMs: (now + ttlSeconds) * 1000 }, { headers });
  } catch (reason) { return reject(reason instanceof ProfileDenied ? reason.status : 502); }
}
