// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSignedProxyUrl,
  concatUint8Arrays,
  fromBase64Url,
  isPrivateOrLoopbackHost,
  parseKeepTracksParam,
  sealUpstreamHeaders,
  signProxyTicket,
  unsealUpstreamHeaders,
  verifyProxyTicket,
} from '../src/index.mjs';
import { createNodeProxyServer } from '../src/node-server.mjs';
import { makeCluster, makeElement } from './cluster-window.mjs';
import { profileMount } from './profile-mount.mjs';
import worker from '../src/worker.mjs';

const SIGN_SECRET = 'test-signing-secret-32-chars-minimum!!';
const SEAL_SECRET = 'test-sealing-secret-32-chars-minimum!!';

test('server grants cannot change tracks, window, layout, method or turn into whole file reads', async () => {
  const signed = {
    proxyBaseUrl: 'https://proxy.example/edge', upstreamUrl: 'https://server.example/Playback/Matroska/Window',
    signingSecret: SIGN_SECRET, sealingSecret: SEAL_SECRET, sealUpstreamUrl: true,
    upstreamHeaders: { 'X-MediaManager-Window': 'private-grant' }, ttlSeconds: 30, nowEpochSeconds: 1000,
  };
  const selection = /** @type {const} */ ({ start: 17, end: 70, method: 'GET', layout: 'sparse', noRedirect: true });
  const keepTracks = [1, 257];
  await assert.rejects(buildSignedProxyUrl({ ...signed, mediaScope: 'raw', keepTracks }), /scope/);
  await assert.rejects(buildSignedProxyUrl({ ...signed, mediaScope: selection }), /scope/);
  for (const change of [{ start: -1 }, { start: 65 }, { end: 2 ** 53 }, { end: 2 ** 28 }]) {
    await assert.rejects(buildSignedProxyUrl({ ...signed, keepTracks, mediaScope: { ...selection, ...change } }), /scope/);
  }
  const raw = await buildSignedProxyUrl({ ...signed, mediaScope: 'raw' });
  const url = new URL(await buildSignedProxyUrl({ ...signed, keepTracks, mediaScope: selection }));
  const ticket = url.searchParams.get('ticket');
  assert.ok(ticket);
  const body = new TextDecoder().decode(fromBase64Url(ticket.split('.')[0]));
  assert.doesNotMatch(body, /private-grant|server\.example/u);
  assert.equal(JSON.parse(body).v, 2);
  const decoded = await verifyProxyTicket(ticket, SIGN_SECRET, 1029, SEAL_SECRET);
  assert.deepEqual(decoded.keepTracks, keepTracks);
  assert.deepEqual(decoded.mediaScope, selection);
  await assert.rejects(verifyProxyTicket(ticket, SIGN_SECRET, 1030, SEAL_SECRET), /Expired/);
  /** @type {(string | null)[][]} */
  const reads = [];
  const env = {
    PROXY_SIGNING_SECRET: SIGN_SECRET, PROXY_SEALING_SECRET: SEAL_SECRET, nowEpochSeconds: () => 1010,
    /** @type {typeof fetch} */
    upstreamFetch: async (target, init) => {
      const request = new Request(target, init);
      reads.push([request.url, request.headers.get('Range'), request.headers.get('X-MediaManager-Window')]);
      return Response.redirect('https://server.example/other');
    },
  };
  const compact = new URL(url);
  compact.searchParams.delete('layout');
  for (const input of [
    new Request(compact), new Request(url.href.replace('17-70', '17-80')),
    new Request(url.href.replace('&window=17-70&layout=sparse', '')),
    new Request(url, { method: 'HEAD' }), new Request(url, { headers: { Range: 'bytes=17-70' } }),
    new Request(raw + '&window=17-70&keepTracks=1'),
    ...[raw, url.href].flatMap(href => [new Request(href + '&strip=0'), new Request(href + '&strip=1'),
      new Request(href + '&keepTracks=1,2'), new Request(href, { headers: { 'X-Stream-Strip-Tracks': '257' } })]),
  ]) {
    assert.equal((await worker.fetch(input, env)).status, 400);
  }
  assert.equal(reads.length, 0);
  assert.equal((await worker.fetch(new Request(url), env)).status, 502);
  assert.deepEqual(reads, [[signed.upstreamUrl, 'bytes=17-70', 'private-grant']]);
});

test('one-byte chunks keep full Matroska track numbers across ticket, query and header selections', async () => {
  const numbers = [257, 65540, 4294967295];
  assert.deepEqual(parseKeepTracksParam('257,65540,257,4294967295'), numbers);
  assert.equal(parseKeepTracksParam('1,4294967296'), undefined);
  const origin = 'https://storage.example/file.mkv';
  for (const keepTracks of [[], [0], [1, -3], [256, 2.5], [4294967296], Array(256).fill(1)]) {
    await assert.rejects(signProxyTicket({ url: origin, exp: 9999, keepTracks }, SIGN_SECRET), /track/);
  }
  const cluster = makeCluster(0, [
    makeElement([0xa3], Uint8Array.of(0x41, 1, 0, 0, 0x80, 0x61)),
    makeElement([0xa3], Uint8Array.of(0x21, 0, 4, 0, 0, 0x80, 0x62)),
    makeElement([0xa0], makeElement([0xa1], Uint8Array.of(8, 255, 255, 255, 255, 0, 0, 0, 0x63))),
  ]);
  const endpoint = new URL(await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example/', upstreamUrl: origin,
    signingSecret: SIGN_SECRET, keepTracks: numbers.slice(0, 1), nowEpochSeconds: 1000 }));
  endpoint.searchParams.set('window', '0-' + (cluster.length - 1));
  const env = {
    PROXY_SIGNING_SECRET: SIGN_SECRET, nowEpochSeconds: () => 1000,
    upstreamFetch: async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of cluster) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { status: 206, headers: { 'Content-Range': 'bytes 0-' + (cluster.length - 1) + '/' + cluster.length } }),
  };
  for (const [i, number] of numbers.entries()) {
    const url = new URL(endpoint), headers = new Headers();
    if (i === 1) url.searchParams.set('keepTracks', String(number));
    if (i === 2) headers.set('X-Stream-Strip-Tracks', String(number));
    for (const sparse of [false, true]) {
      if (sparse) url.searchParams.set('layout', 'sparse');
      const response = await worker.fetch(new Request(url, { headers }), env);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('X-Stream-Keep-Tracks'), String(number));
      const bytes = new Uint8Array(await response.arrayBuffer());
      assert.deepEqual([...bytes].filter(b => b >= 0x61 && b <= 0x63), [0x61 + i]);
    }
  }
});

test('authenticated health checks verify delivery credentials without contacting an upstream or exposing media', async () => {
  const nonce = crypto.randomUUID();
  const env = { PROXY_SIGNING_SECRET: SIGN_SECRET, PROXY_SEALING_SECRET: SEAL_SECRET,
    nowEpochSeconds: () => 1000, upstreamFetch: async () => assert.fail('Unexpected upstream request') };
  const make = async (upstreamUrl = 'https://check.mediamanager.invalid/' + nonce) => new URL(await buildSignedProxyUrl({
    proxyBaseUrl: 'https://proxy.example/edge/', upstreamUrl, mode: 'server-proxy', sealUpstreamUrl: true,
    signingSecret: SIGN_SECRET, sealingSecret: SEAL_SECRET, nowEpochSeconds: 1000, ttlSeconds: 30,
  }));
  const url = await make();
  assert.ok(!url.href.includes(nonce));
  assert.equal((await worker.fetch(new Request(url), env)).status, 403);
  url.pathname = '/edge/health';
  const response = await worker.fetch(new Request(url), env);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('X-Stream-Check'), nonce);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  for (const change of [{ PROXY_SIGNING_SECRET: SEAL_SECRET }, { PROXY_SEALING_SECRET: SIGN_SECRET }, { nowEpochSeconds: () => 1031 }]) {
    const denied = await worker.fetch(new Request(url), { ...env, ...change });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('X-Stream-Check'), null);
  }
  const media = await make('https://storage.example/file?secret=sensitive');
  media.pathname = '/edge/health';
  const denied = await worker.fetch(new Request(media), env);
  assert.equal(denied.status, 403);
  assert.equal(await denied.text(), '');
});

test('the issuer releases a stalled selection before contacting the account', { timeout: 5000 }, async t => {
  const source = 'https://library.example/subpath/', origin = 'https://player.example';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = 0, reads = 0;
  const init = {
    method: 'POST', duplex: 'half',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Emby-Token': 'user-session' },
    body: new ReadableStream({ cancel() { cancelled++; } }),
  };
  const result = worker.fetch(new Request(source + 'mediamanager-proxy/tickets', init), {
    PROXY_SIGNING_SECRET: SIGN_SECRET, ALLOWED_ORIGINS: origin, CLIENT_PROXY_PUBLIC_URL: 'https://edge.example/proxy/',
    CLIENT_PROXY_PROFILES: JSON.stringify([{ source, userId: 'viewer', revision: 'approval' }]),
    async upstreamFetch() { reads++; return new Response(null, { status: 403 }); },
  });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10000);
  assert.equal((await result).status, 408);
  assert.equal(cancelled, 1);
  assert.equal(reads, 0);
});

test('issuer disconnects and revoked approvals stop account and playback reads even with a non-cooperative transport', {
  timeout: 5000,
}, async () => {
  const source = 'https://library.example/subpath/', origin = 'https://player.example';
  const profile = { source, userId: 'viewer', revision: 'approval' };
  const issuer = source + 'mediamanager-proxy/tickets';
  const selection = { userId: 'viewer', itemId: 'film', mediaSourceId: 'edition', playSessionId: 'session', deviceId: 'player',
    audioStreamIndex: 1, audioStreamIndices: [1, 2], directPlayProfile: { Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'flac' } };
  const user = { Id: 'viewer', Policy: { EnableMediaPlayback: true } };
  for (const phase of ['session', 'identity', 'permission', 'late', 'revoked', 'denied', 'oversized']) {
    let queries = 0, cancelled = 0;
    const lifetime = new AbortController();
    /** @type {() => void} */
    let ready = () => assert.fail('Unexpected authorization request');
    const started = new Promise(resolve => { ready = () => resolve(undefined); });
    /** @type {(response: Response) => void} */
    let deliver = () => assert.fail('Unexpected late response');
    const response = () => new Response(new ReadableStream({
      pull(controller) {
        if (phase === 'oversized') controller.enqueue(new Uint8Array(1024 * 1024));
        else ready();
      },
      cancel() { cancelled++; return new Promise(() => {}); },
    }), { status: phase === 'denied' ? 401 : 200 });
    /** @type {import('../src/proxy-handler.mjs').ProxyEnv} */
    const env = {
      PROXY_SIGNING_SECRET: SIGN_SECRET, PROXY_SEALING_SECRET: SEAL_SECRET, ALLOWED_ORIGINS: origin,
      CLIENT_PROXY_PUBLIC_URL: 'https://edge.example/proxy/',
      CLIENT_PROXY_PROFILES: JSON.stringify([{ ...profile, kind: phase === 'session' ? 'emby' : 'jellyfin' }]),
      async upstreamFetch() {
        queries++;
        if (phase === 'permission' && queries === 1) return Response.json(user);
        if (phase === 'revoked') { env.CLIENT_PROXY_PROFILES = '[]'; return Response.json(user); }
        if (phase === 'late') return new Promise(resolve => { deliver = resolve; ready(); });
        return response();
      },
    };
    const result = worker.fetch(new Request(issuer, { method: 'POST', signal: lifetime.signal,
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Emby-Token': 'user-session' },
      body: JSON.stringify(selection) }), env);
    if (!['revoked', 'oversized', 'denied'].includes(phase)) {
      await started;
      lifetime.abort();
    }
    const denied = await result;
    assert.equal(denied.status, phase === 'revoked' ? 403 : phase === 'denied' ? 401 : 502, phase);
    assert.equal(await denied.text(), '');
    if (phase === 'late') {
      deliver(response());
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(cancelled, phase === 'revoked' ? 0 : 1, phase);
    assert.equal(queries, phase === 'permission' ? 2 : 1, phase);
  }
});

test('a ticket requires fresh and complete session, policy and playback documents', async () => {
  const source = 'https://library.example/emby/', origin = 'https://player.example';
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Emby-Token': 'user-session' };
  const selection = { userId: 'viewer', itemId: 'movie', mediaSourceId: 'edition', playSessionId: 'playing', deviceId: 'device',
    audioStreamIndex: 1, audioStreamIndices: [1, 2], directPlayProfile: { Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'flac' } };
  const edition = { Id: 'edition', SupportsDirectPlay: true, Container: 'mkv',
    MediaStreams: [{ Type: 'Video', Index: 0 }, { Type: 'Audio', Index: 1 }, { Type: 'Audio', Index: 2 }] };
  for (const phase of ['session', 'policy', 'permission']) for (const failure of [
    'accepted', 'partial', 'range', 'short', 'long', 'oversized', 'decoded', 'complete',
  ]) {
    /** @type {string[]} */
    const calls = [];
    /** @type {AbortSignal[]} */
    const signals = [];
    const result = await worker.fetch(new Request(source + 'mediamanager-proxy/tickets', {
      method: 'POST', headers, body: JSON.stringify(selection),
    }), {
      PROXY_SIGNING_SECRET: SIGN_SECRET, CLIENT_PROXY_PUBLIC_URL: 'https://edge.example/', ALLOWED_ORIGINS: origin,
      CLIENT_PROXY_PROFILES: JSON.stringify([{ source, userId: 'viewer', revision: 'active', kind: 'emby' }]),
      async upstreamFetch(input, init) {
        assert.ok(init?.signal);
        signals.push(init.signal);
        const request = new Request(input, init);
        assert.equal(request.cache, 'no-store');
        assert.equal(request.credentials, 'omit');
        assert.equal(request.redirect, 'manual');
        const url = new URL(request.url);
        const current = url.pathname.endsWith('/Sessions') ? 'session' :
          url.pathname.endsWith('/Users/viewer') ? 'policy' : 'permission';
        calls.push(current);
        const json = JSON.stringify(current === 'session'
          ? [{ UserId: 'viewer', DeviceId: url.searchParams.get('DeviceId'), Client: 'MediaManager Proxy' }]
          : current === 'policy' ? { Id: 'viewer', Policy: { EnableMediaPlayback: true } } : { MediaSources: [edition] });
        if (current !== phase) return new Response(json);
        const response = new Headers();
        let length = json.length;
        if (failure === 'range') response.set('Content-Range', 'bytes 0-' + (length - 1) + '/' + (length + 1));
        if (failure === 'decoded') response.set('Content-Encoding', 'gzip');
        if (failure === 'short') length++;
        if (failure === 'long' || failure === 'decoded') length--;
        if (failure === 'oversized') length = 8 * 1024 * 1024 + 1;
        response.set('Content-Length', String(length).padStart(6, '0'));
        return new Response(json, { status: failure === 'partial' ? 206 : failure === 'accepted' ? 202 : 200, headers: response });
      },
    });
    const phases = ['session', 'policy', 'permission'];
    const valid = failure === 'complete' || failure === 'decoded';
    const label = phase + ' ' + failure;
    assert.deepEqual(calls, valid ? phases : phases.slice(0, phases.indexOf(phase) + 1), label);
    assert.equal(signals.at(-1)?.aborted, !valid, label);
    if (valid) {
      assert.equal(result.status, 200, label);
      assert.deepEqual((await result.json()).audioStreamIndices, selection.audioStreamIndices);
    } else {
      assert.equal(result.status, ['short', 'long', 'oversized'].includes(failure) ? 502 : 403, label);
      assert.equal(await result.text(), '', label);
    }
  }
});

test('issuer, delivery and SDK reject ambiguous mounts before sending credentials', async () => {
  const origin = 'https://player.example';
  const profile = { source: 'https://library.example/group/api', userId: 'viewer', revision: 'active' };
  const edge = 'https://edge.example/group/media';
  const signed = { signingSecret: SIGN_SECRET, upstreamUrl: 'https://cdn.example/movie.mkv?key=one&key=two' };
  let requests = 0;
  for (const suffix of ['?', '#', '?#', '?format=json', '#section', '\\prefix', ' extra']) {
    await assert.rejects(buildSignedProxyUrl({ ...signed, proxyBaseUrl: edge + suffix }), /mount/);
    for (const invalidSource of [true, false]) {
      // These are the credentials and the actual parent path that a misplaced
      // slash after an empty query or fragment would otherwise select.
      const mount = invalidSource ? 'https://library.example/group' : profile.source;
      const response = await worker.fetch(new Request(mount + '/mediamanager-proxy/tickets', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Emby-Token': 'viewer-session' },
        body: JSON.stringify({ userId: 'viewer', itemId: 'movie', mediaSourceId: 'edition', playSessionId: 'playing', deviceId: 'device',
          audioStreamIndex: 1, audioStreamIndices: [1, 2], directPlayProfile: { Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'flac' } }),
      }), {
        PROXY_SIGNING_SECRET: SIGN_SECRET, ALLOWED_ORIGINS: origin, CLIENT_PROXY_PUBLIC_URL: invalidSource ? edge : edge + suffix,
        CLIENT_PROXY_PROFILES: JSON.stringify([{ ...profile, source: invalidSource ? profile.source + suffix : profile.source }]),
        async upstreamFetch() { requests++; return new Response(null, { status: 401 }); },
      });
      assert.equal(response.status, 503);
    }
  }
  assert.equal(requests, 0);
  const url = new URL(await buildSignedProxyUrl({ ...signed, proxyBaseUrl: edge + '%3F%23' }));
  assert.equal(url.pathname, '/group/media%3F%23/stream');
  const ticket = url.searchParams.get('ticket');
  assert.ok(ticket);
  assert.equal((await verifyProxyTicket(ticket, SIGN_SECRET)).url, signed.upstreamUrl);
});

test('profile issuer checks current source permissions and binds finite reads to the active grant, edition and player origin', async () => {
  const source = 'https://library.example/emby/', origin = 'https://player.example';
  const profile = { source, userId: 'viewer', revision: 'approval-1' };
  const issuer = source + 'mediamanager-proxy/tickets';
  const selection = { userId: 'viewer', itemId: '17', mediaSourceId: 'edition_9', playSessionId: 'playing', deviceId: 'device',
    audioStreamIndex: 1, audioStreamIndices: [1, 2], directPlayProfile: { Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'flac' } };
  const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Emby-Token': 'user-session' };
  let now = 1000, mediaReads = 0, calls = 0, direct = true, canPlay = true, userId = profile.userId, mediaStatus = 206;
  let externalAudio = false, planLimited = false;
  let duplicateEdition = false, videoIndex = 0, alternate = 2;
  let playerAgent = 'Jellyfin for Android/2.7.3 (Linux;Android 13) AndroidXMedia3/1.8.0';
  const identityDevices = new Map();
  /** @type {import('../src/proxy-handler.mjs').ProxyEnv} */
  const env = {
    PROXY_SIGNING_SECRET: SIGN_SECRET, PROXY_SEALING_SECRET: SEAL_SECRET,
    CLIENT_PROXY_PUBLIC_URL: 'https://edge.example/proxy/', CLIENT_PROXY_PROFILES: JSON.stringify([profile]),
    ALLOWED_ORIGINS: origin, nowEpochSeconds: () => now,
    async upstreamFetch(input, init) {
      const req = new Request(input, init);
      assert.equal(req.redirect, 'manual');
      assert.equal(new URL(req.url).origin, new URL(source).origin);
      assert.equal(req.headers.get('Cookie'), null);
      calls++;
      const url = new URL(req.url);
      assert.equal(req.headers.get('User-Agent'), url.pathname === '/emby/Videos/17/stream' ? playerAgent : null);
      if (url.pathname === '/emby/Sessions') {
        const device = url.searchParams.get('DeviceId');
        const token = req.headers.get('X-Emby-Token');
        assert.ok(device && token && device !== selection.deviceId);
        assert.ok(req.headers.get('X-Emby-Authorization')?.includes('DeviceId="' + device + '"'));
        if (identityDevices.has(token)) assert.equal(device, identityDevices.get(token));
        identityDevices.set(token, device);
        return Response.json([{ Client: 'MediaManager Proxy', DeviceId: device, UserId: token === 'user-session' ? userId : 'different' }]);
      }
      if (req.headers.get('Authorization') !== 'MediaBrowser Client="MediaManager Proxy", DeviceId="device", Token="user-session"') {
        return new Response(null, { status: 401 });
      }
      if (req.url === source + 'Users/Me' || req.url === source + 'Users/viewer')
        return Response.json({ Id: userId, Policy: { EnableMediaPlayback: canPlay } });
      if (url.pathname === '/emby/Items/17/PlaybackInfo') {
        assert.equal(url.searchParams.get('IsPlayback'), 'true');
        if (planLimited) return Response.json({ ErrorCode: 'PlanLimitExceeded', MediaSources: [] });
        assert.equal(url.searchParams.get('EnableTranscoding'), 'false');
        assert.equal(url.searchParams.get('MediaSourceId'), selection.mediaSourceId);
        assert.deepEqual((await req.json()).DeviceProfile.DirectPlayProfiles, [{ Type: 'Video', ...selection.directPlayProfile }]);
        const edition = { Id: selection.mediaSourceId, SupportsDirectPlay: direct, Container: 'mkv',
          MediaStreams: [{ Type: 'Video', Index: videoIndex }, { Type: 'Audio', Index: alternate, IsExternal: externalAudio },
            { Type: 'Audio', Index: 1 }, { Type: 'Audio', Index: 90, IsExternal: true }] };
        return Response.json({ MediaSources: duplicateEdition ? [edition, edition] : [edition] });
      }
      assert.equal(url.pathname, '/emby/Videos/17/stream');
      assert.deepEqual(Object.fromEntries(url.searchParams), { Static: 'true', MediaSourceId: 'edition_9', DeviceId: 'device', PlaySessionId: 'playing' });
      assert.equal(req.headers.get('Range'), 'bytes=0-31');
      mediaReads++;
      if (mediaStatus === 302) return Response.redirect('https://other.example/movie', 302);
      return mediaStatus === 206 ? new Response(new Uint8Array(32), { status: 206, headers: { 'Content-Range': 'bytes 0-31/64' } })
        : new Response('private upstream error', { status: mediaStatus });
    },
  };
  const mint = (args = selection, auth = headers, url = issuer) => worker.fetch(new Request(url, {
    method: 'POST', headers: auth, body: JSON.stringify(args),
  }), env);
  const preflight = await worker.fetch(new Request(issuer, { method: 'OPTIONS', headers: { Origin: origin } }), env);
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers') ?? '', /X-Emby-Token/i);
  assert.equal((await mint(selection, { ...headers, Origin: 'https://other.example' })).status, 403);
  assert.equal((await mint(selection, { ...headers, 'X-Emby-Token': '' })).status, 401);
  assert.equal((await mint({ ...selection, itemId: '../Users' })).status, 400);
  for (const audioStreamIndices of [[], [1], [1, 1], [2, 1], [-1, 1], [1, 1.5], [2, 3]]) {
    assert.equal((await mint({ ...selection, audioStreamIndices })).status, 400);
  }
  assert.equal((await mint({ ...selection, userId: 'another' })).status, 403);
  assert.equal((await mint(selection, headers, 'https://other.example/emby/mediamanager-proxy/tickets')).status, 403);
  env.ALLOWED_ORIGINS = '*';
  assert.equal((await mint()).status, 403);
  env.ALLOWED_ORIGINS = origin;
  assert.equal(calls, 0);
  assert.equal((await mint(selection, { ...headers, 'X-Emby-Token': 'revoked' })).status, 401);
  userId = 'different';
  assert.equal((await mint()).status, 403);
  userId = 'viewer'; canPlay = false;
  assert.equal((await mint()).status, 403);
  canPlay = true; direct = false;
  assert.equal((await mint()).status, 403);
  direct = true;
  externalAudio = true;
  assert.equal((await mint()).status, 403);
  externalAudio = false;
  duplicateEdition = true;
  assert.equal((await mint()).status, 403);
  duplicateEdition = false;
  videoIndex = 1;
  assert.equal((await mint()).status, 403);
  videoIndex = 0;
  for (const index of [1, 1.25, 3]) {
    alternate = index;
    assert.equal((await mint()).status, 403);
  }
  alternate = 7;
  const sparse = await mint({ ...selection, audioStreamIndices: [1, 7] });
  assert.equal(sparse.status, 200);
  assert.deepEqual((await sparse.json()).audioStreamIndices, [1, 7]);
  alternate = 2;
  planLimited = true;
  assert.equal((await mint()).status, 403);
  assert.equal(mediaReads, 0);
  planLimited = false;
  const issued = await mint();
  assert.equal(issued.status, 200);
  assert.equal(issued.headers.get('Cache-Control'), 'private, no-store');
  const { endpoint, expiresAtMs, audioStreamIndices } = await issued.json();
  assert.deepEqual(audioStreamIndices, [1, 2]);
  assert.equal(expiresAtMs, 1300000);
  const token = new URL(endpoint).searchParams.get('ticket');
  assert.ok(token);
  const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(token.split('.')[0])));
  assert.ok(claims.sh && claims.su && !claims.url);
  const read = (range = 'bytes=0-31', from = origin, address = endpoint) => worker.fetch(new Request(address, {
    headers: { Origin: from, Range: range, 'User-Agent': 'Browser/1.0' },
  }), env);
  assert.equal((await read('bytes=0-31', 'https://other.example')).status, 403);
  assert.equal((await read('bytes=0-')).status, 400);
  assert.equal((await read('bytes=0-9000000')).status, 400);
  assert.equal((await worker.fetch(new Request(endpoint), env)).status, 403);
  assert.equal((await worker.fetch(new Request(endpoint, { headers: { Origin: origin } }), env)).status, 400);
  assert.equal((await read()).status, 206);
  mediaStatus = 302;
  const redirected = await read();
  assert.equal(redirected.status, 502);
  assert.equal(redirected.headers.get('Location'), null);
  mediaStatus = 401;
  const revokedSession = await read();
  assert.equal(revokedSession.status, 401);
  assert.equal(await revokedSession.text(), '');
  env.CLIENT_PROXY_PROFILES = JSON.stringify([{ ...profile, revision: 'approval-2' }]);
  assert.equal((await read()).status, 403);
  env.CLIENT_PROXY_PROFILES = '[]';
  assert.equal((await mint()).status, 403);
  assert.equal((await read()).status, 403);
  env.CLIENT_PROXY_PROFILES = JSON.stringify([profile]);
  now = expiresAtMs / 1000;
  assert.equal((await read()).status, 401);
  assert.equal(mediaReads, 3);

  env.CLIENT_PROXY_PROFILES = JSON.stringify([{ ...profile, kind: 'emby' }]);
  playerAgent = 'Emby/3.5.82 (Linux;Android 13) AndroidXMedia3/1.11.1';
  mediaStatus = 206;
  const emby = await mint();
  assert.equal(emby.status, 200);
  assert.equal((await read('bytes=0-31', origin, (await emby.json()).endpoint)).status, 206);
  assert.equal((await mint()).status, 200);
  assert.equal((await mint(selection, { ...headers, 'X-Emby-Token': 'other-user-session' })).status, 403);
  assert.notEqual(identityDevices.get('user-session'), identityDevices.get('other-user-session'));
  canPlay = false;
  assert.equal((await mint()).status, 403);
});

test('Matroska aliases require one exact edition with supported embedded video and selected audio', async () => {
  const source = 'https://library.example/api/', origin = 'https://player.example';
  const Id = 'ab01234567894abc8def0123456789ab';
  const video = { Type: 'Video', Index: 0, Codec: 'H264' };
  const cover = { Type: 'Video', Index: 5, Codec: 'mjpeg', IsAttachedPic: true };
  const first = { Type: 'Audio', Index: 1, Codec: 'aac' };
  const selected = { Type: 'Audio', Index: 3, Codec: 'FLAC' };
  const edition = { Id, Container: 'mkv,webm', SupportsDirectPlay: true, MediaStreams: [cover, first, video, selected] };
  const selection = { userId: 'viewer', itemId: 'movie', mediaSourceId: Id, playSessionId: 'playing', deviceId: 'device',
    audioStreamIndex: 3, audioStreamIndices: [1, 3], directPlayProfile: { Container: 'mkv,matroska,webm', VideoCodec: 'vp9,h264', AudioCodec: 'flac' } };
  let queries = 0;
  /** @param {unknown[]} mediaSources */
  const mint = (mediaSources, request = selection) => worker.fetch(new Request(source + 'mediamanager-proxy/tickets', {
    method: 'POST', headers: { Origin: origin, 'X-Emby-Token': 'session', 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  }), {
    PROXY_SIGNING_SECRET: SIGN_SECRET, CLIENT_PROXY_PUBLIC_URL: 'https://edge.example/', ALLOWED_ORIGINS: origin,
    CLIENT_PROXY_PROFILES: JSON.stringify([{ source, userId: 'viewer', revision: 'active' }]),
    async upstreamFetch(input, init) {
      queries++;
      const req = new Request(input, init);
      if (req.url === source + 'Users/Me') return Response.json({ Id: 'viewer', Policy: { EnableMediaPlayback: true } });
      assert.equal(new URL(req.url).pathname, '/api/Items/movie/PlaybackInfo');
      assert.equal(new URL(req.url).searchParams.get('AudioStreamIndex'), '3');
      return Response.json({ MediaSources: mediaSources });
    },
  });
  assert.equal((await mint([edition], { ...selection,
    directPlayProfile: { ...selection.directPlayProfile, Container: 'webm,mp4' } })).status, 400);
  assert.equal(queries, 0);
  for (const Container of ['mkv,webm', 'matroska,webm', 'webm, MKV', 'mkv', 'Matroska']) {
    const response = await mint([{ ...edition, Container }]);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).audioStreamIndices, [1, 3]);
  }
  const alias = 'AB012345-6789-4ABC-8DEF-0123456789AB';
  for (const Type of ['Grouping', 1, 'Default', 0]) {
    const response = await mint([{ Id: 'other', Type: 'Placeholder' }, { ...edition, Type, IsPlaceholder: false }]);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).audioStreamIndices, [1, 3]);
  }
  const ineligible = [{ RequiresOpening: true }, { RequiresClosing: true }, { IsInfiniteStream: true },
    { LiveStreamId: 'opened', RequiresClosing: false }, { IsPlaceHolder: true }, { IsPlaceholder: true },
    { IsPlaceholder: true, IsPlaceHolder: false }, { Type: 'Placeholder' }, { Type: 'PLACEHOLDER' },
    { Type: 'PlaceHolder ' }, { Type: 2 }, { Type: '2' }];
  for (const denied of [
    [edition, { ...edition, Id: alias }],
    [{ ...edition, Id: Id.toUpperCase() }],
    ...ineligible.flatMap(state => [[{ ...edition, ...state }], [edition, { Id, ...state }], [{ Id: alias, ...state }, edition]]),
    ...['webm', 'notmkv,webm', 'mkv2', ['mkv'], null].map(Container => [{ ...edition, Container }]),
    ...[[cover, first, selected], [{ ...video, IsExternal: true }, first, selected],
      [{ ...video, Codec: 'av1' }, first, selected], [video, first, { ...selected, Codec: 'aac' }]]
      .map(MediaStreams => [{ ...edition, MediaStreams }]),
  ]) {
    const response = await mint(denied);
    assert.equal(response.status, 403);
    assert.equal(await response.text(), '');
  }
});

test('HMAC-SHA256 ticket signing, verification, tamper detection, and AES-256-GCM header sealing', async () => {
  const sealed = await sealUpstreamHeaders({
    Referer: 'https://cloud.example.com/drive',
    Cookie: 'session_token=super-secret-cookie',
    'User-Agent': 'MediaManager-Storage/1.0',
  }, SEAL_SECRET);

  assert.equal(sealed.includes('super-secret-cookie'), false);
  assert.equal(sealed.includes('Referer'), false);

  const unsealed = await unsealUpstreamHeaders(sealed, SEAL_SECRET);
  assert.equal(unsealed.Referer, 'https://cloud.example.com/drive');
  assert.equal(unsealed.Cookie, 'session_token=super-secret-cookie');

  await assert.rejects(() => unsealUpstreamHeaders(sealed, SIGN_SECRET));

  const token = await signProxyTicket({
    url: 'https://cdn.example.com/media/film.mkv',
    exp: 2000,
    sealedHeaders: sealed,
    keepTracks: [1, 2],
    mode: 'redirect-proxy',
  }, SIGN_SECRET);

  const verified = await verifyProxyTicket(token, SIGN_SECRET, 1500);
  assert.equal(verified.url, 'https://cdn.example.com/media/film.mkv');
  assert.deepEqual(verified.keepTracks, [1, 2]);
  assert.equal(verified.mode, 'redirect-proxy');

  // Expired ticket rejected
  await assert.rejects(() => verifyProxyTicket(token, SIGN_SECRET, 2001), /Expired/);

  // Tampered signature rejected
  const flipped = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
  await assert.rejects(() => verifyProxyTicket(flipped, SIGN_SECRET, 1500), /Invalid proxy ticket signature/);
});

test('SSRF private and loopback hostname classifier blocks RFC1918, loopback, link-local, and IPv6 ULA', () => {
  for (const blocked of [
    'localhost', 'api.localhost', 'nas.local', 'db.internal', 'localhost.', 'api.localhost.', 'NAS.Local.', 'db.internal.',
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.50',
    '169.254.169.254', '100.64.10.2', '0.0.0.0',
    '::1', '[::1]', '[fe80::1]', '[fd12:3456::1]', '[::ffff:127.0.0.1]',
  ]) {
    assert.equal(isPrivateOrLoopbackHost(blocked), true, `Expected ${blocked} to be blocked`);
  }

  for (const allowed of ['cdn.example.com', 'cdn.example.com.', '1.1.1.1', '93.184.216.34', '172.32.0.1', '[2606:4700:4700::1111]']) {
    assert.equal(isPrivateOrLoopbackHost(allowed), false, `Expected ${allowed} to be allowed`);
  }
});

test('Cloudflare Worker fetch handler enforces CORS, SSRF, sealed headers, Range passthrough, and window stripping', async () => {
  /** @type {{ url: string, headers: Headers, method: string }[]} */
  const upstreamCalls = [];

  // Build a small synthetic Cluster for window stripping test
  const clusterPayload = new Uint8Array([
    0xe7, 0x81, 0x00, // Timestamp = 0
    0xa3, 0x86, 0x81, 0x00, 0x00, 0x80, 0xde, 0xad, // Track 1 SimpleBlock (2 bytes payload)
    0xa3, 0x88, 0x82, 0x00, 0x00, 0x80, 0x11, 0x22, 0x33, 0x44, // Track 2 SimpleBlock (4 bytes payload)
  ]);
  const clusterBytes = new Uint8Array(4 + 1 + clusterPayload.byteLength);
  clusterBytes.set([0x1f, 0x43, 0xb6, 0x75, 0x80 | clusterPayload.byteLength], 0);
  clusterBytes.set(clusterPayload, 5);

  /** @type {import('../src/proxy-handler.mjs').ProxyEnv} */
  const env = {
    PROXY_SIGNING_SECRET: SIGN_SECRET,
    PROXY_SEALING_SECRET: SEAL_SECRET,
    ALLOWED_ORIGINS: 'https://app.mediamanager.dev',
    nowEpochSeconds: () => 1000,
    upstreamFetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const method = init?.method ?? 'GET';
      upstreamCalls.push({ url, headers, method });

      const range = headers.get('Range');
      if (range) {
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (m) {
          const s = Number(m[1]);
          const e = Number(m[2]);
          const slice = clusterBytes.subarray(s, e + 1);
          return new Response(method === 'HEAD' ? null : slice, {
            status: 206,
            headers: {
              'Content-Type': 'video/x-matroska',
              'Accept-Ranges': 'bytes',
              'Content-Length': String(slice.byteLength),
              'Content-Range': `bytes ${s}-${e}/${clusterBytes.byteLength}`,
              ETag: '"mkv-v1"',
              'Last-Modified': 'Sun, 06 Nov 1994 08:49:37 GMT',
            },
          });
        }
      }
      return new Response(method === 'HEAD' ? null : clusterBytes, {
        status: 200,
        headers: {
          'Content-Type': 'video/x-matroska',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(clusterBytes.byteLength),
          ETag: '"mkv-v1"',
        },
      });
    },
  };

  // 1. Health check & CORS preflight
  const preflight = await worker.fetch(new Request('https://proxy.example.workers.dev/stream', {
    method: 'OPTIONS',
    headers: { Origin: 'https://app.mediamanager.dev' },
  }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://app.mediamanager.dev');

  const deniedOrigin = await worker.fetch(new Request('https://proxy.example.workers.dev/stream', {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example.com' },
  }), env);
  assert.equal(deniedOrigin.status, 403);

  const health = await worker.fetch(new Request('https://proxy.example.workers.dev/health'), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', runtime: 'wintercg' });

  // 2. SSRF block on private IP ticket
  const ssrfUrl = await buildSignedProxyUrl({
    proxyBaseUrl: 'https://proxy.example.workers.dev',
    upstreamUrl: 'http://192.168.1.99/secret.mkv',
    signingSecret: SIGN_SECRET,
    nowEpochSeconds: 1000,
  });
  const ssrfRes = await worker.fetch(new Request(ssrfUrl), env);
  assert.equal(ssrfRes.status, 403);

  // 3. Windowed Matroska Cluster track stripping + sealed anti-hotlink header injection
  const signedUrl = await buildSignedProxyUrl({
    proxyBaseUrl: 'https://proxy.example.workers.dev',
    upstreamUrl: 'https://storage.example.org/movies/sample.mkv',
    signingSecret: SIGN_SECRET,
    sealingSecret: SEAL_SECRET,
    sealUpstreamUrl: true,
    upstreamHeaders: {
      Referer: 'https://drive.example.org/',
      Cookie: 'drive_auth=tok123',
      Host: 'spoof.attempt.invalid', // forbidden header must be stripped
    },
    keepTracks: [1],
    nowEpochSeconds: 1000,
    mode: 'redirect-proxy',
  });
  const ticketBody = new URL(signedUrl).searchParams.get('ticket')?.split('.')[0];
  assert.ok(ticketBody);
  assert.doesNotMatch(new TextDecoder().decode(fromBase64Url(ticketBody)), /storage\.example|drive_auth/);

  const winUrl = new URL(signedUrl);
  winUrl.searchParams.set('window', `0-${clusterBytes.byteLength - 1}`);

  const stripRes = await worker.fetch(new Request(winUrl.href, {
    headers: { Origin: 'https://app.mediamanager.dev', 'If-Range': '"mkv-v1"' },
  }), env);
  assert.equal(stripRes.status, 200);
  assert.equal(stripRes.headers.get('X-Stream-Strip-Mode'), 'redirect-proxy');
  assert.equal(stripRes.headers.get('X-Stream-Source-ETag'), '"mkv-v1"');
  assert.equal(stripRes.headers.get('X-Stream-Source-Last-Modified'), 'Sun, 06 Nov 1994 08:49:37 GMT');
  assert.equal(stripRes.headers.has('Last-Modified'), false);
  assert.ok(stripRes.headers.get('Access-Control-Expose-Headers')?.includes('X-Stream-Source-Last-Modified'));
  assert.ok(stripRes.headers.get('Access-Control-Expose-Headers')?.includes('X-Stream-Source-ETag'));
  assert.equal(stripRes.headers.get('X-Stream-Raw-Bytes'), String(clusterBytes.byteLength));
  assert.equal(stripRes.headers.get('X-Stream-Window-Range'), `bytes 0-${clusterBytes.byteLength - 1}/${clusterBytes.byteLength}`);
  for (const header of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag']) assert.equal(stripRes.headers.has(header), false);
  assert.ok(stripRes.headers.get('Access-Control-Expose-Headers')?.includes('Content-Range'));

  const strippedBytes = new Uint8Array(await stripRes.arrayBuffer());
  assert.ok(strippedBytes.byteLength < clusterBytes.byteLength);

  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].headers.get('If-Range'), '"mkv-v1"');
  assert.equal(upstreamCalls[0].headers.get('Referer'), 'https://drive.example.org/');
  assert.equal(upstreamCalls[0].headers.get('Cookie'), 'drive_auth=tok123');
  assert.equal(upstreamCalls[0].headers.get('Host'), null);
  assert.equal(upstreamCalls[0].headers.get('Range'), `bytes=0-${clusterBytes.byteLength - 1}`);

  for (const target of [signedUrl + '&layout=sparse', winUrl.href + '&layout=other',
    winUrl.href + '&layout=sparse&strip=0', winUrl.href + '&layout=sparse&layout=sparse',
    winUrl.href + '&strip=0', signedUrl + '&window=', signedUrl + '&window=0-3',
    winUrl.href + '&window=0-9', winUrl.href + '&keepTracks=1&keepTracks=2',
    ...['', '1,', '1,0', '1,4294967296', '1,00000000001', '1,2.0', '1,3e0', '0x10', '1,'.repeat(255) + '1']
      .map(value => winUrl.href + '&keepTracks=' + value)]) {
    assert.equal((await worker.fetch(new Request(target), env)).status, 400);
  }
  for (const method of ['GET', 'HEAD']) {
    const mixed = new Request(winUrl.href, { method, headers: { Range: 'bytes=0-9' } });
    assert.equal((await worker.fetch(mixed, env)).status, 400);
    const ambiguous = new Request(winUrl.href + '&keepTracks=1', { method, headers: { 'X-Stream-Strip-Tracks': '2' } });
    assert.equal((await worker.fetch(ambiguous, env)).status, 400);
  }
  assert.equal(upstreamCalls.length, 1);
  const sparse = await worker.fetch(new Request(winUrl.href + '&layout=sparse'), env);
  assert.equal(sparse.headers.get('X-Stream-Window-Layout'), 'sparse');
  assert.deepEqual([...new Uint8Array(await sparse.arrayBuffer())], [...strippedBytes, 0xec, 0x84, 0, 0, 0, 10]);

  for (const target of [signedUrl, winUrl.href]) {
    const head = await worker.fetch(new Request(target, { method: 'HEAD' }), env);
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('X-Stream-Raw-Bytes'), String(clusterBytes.byteLength));
    assert.equal(head.headers.get('X-Stream-Keep-Tracks'), '1');
    assert.equal(head.headers.get('X-Stream-Source-ETag'), target === signedUrl ? null : '"mkv-v1"');
    for (const name of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified', 'Accept-Ranges']) {
      assert.equal(head.headers.has(name), false, name);
    }
    assert.equal(upstreamCalls.at(-1)?.method, 'HEAD');
  }

  for (const method of ['GET', 'HEAD']) {
    const dateRead = await worker.fetch(new Request(winUrl.href, { method, headers: { 'If-Range': 'Sun, 06 Nov 1994 08:49:37 GMT' } }), env);
    assert.equal(dateRead.status, 200);
    assert.equal(dateRead.headers.get('X-Stream-Source-Last-Modified'), 'Sun, 06 Nov 1994 08:49:37 GMT');
    await dateRead.arrayBuffer();
    for (const tag of ['"previous-edition"', 'W/"mkv-v1"', 'Sun, 06 Nov 1994 08:49:38 GMT']) {
      const stale = await worker.fetch(new Request(winUrl.href, { method, headers: { 'If-Range': tag } }), env);
      assert.equal(stale.status, 502);
      assert.equal(stale.headers.has('X-Stream-Window-Range'), false);
    }
  }

  // An ordinary Range request keeps the original offsets even with signed track selections.
  const rangeRes = await worker.fetch(new Request(signedUrl, {
    headers: { Range: 'bytes=0-9', Origin: 'https://app.mediamanager.dev' },
  }), env);
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('ETag'), '"mkv-v1"');
  assert.equal(rangeRes.headers.has('X-Stream-Source-ETag'), false);
  assert.equal(rangeRes.headers.get('Content-Range'), `bytes 0-9/${clusterBytes.byteLength}`);
  assert.equal(rangeRes.headers.get('Content-Length'), '10');
  const rawSlice = new Uint8Array(await rangeRes.arrayBuffer());
  assert.deepEqual(rawSlice, clusterBytes.subarray(0, 10));

  const wrongWindow = new URL(winUrl);
  wrongWindow.searchParams.set('window', `0-${clusterBytes.byteLength}`);
  const rejected = await worker.fetch(new Request(wrongWindow), env);
  assert.equal(rejected.status, 502);
});

test('disconnecting an active range cancels its source reader even when the origin ignores the signal', { timeout: 15000 }, async t => {
  /** @type {() => void} */
  let release = () => {};
  const cancelled = new Promise(resolve => { release = () => resolve(undefined); });
  let releases = 0;
  const proxy = createNodeProxyServer({ env: {
    PROXY_SIGNING_SECRET: SIGN_SECRET,
    upstreamFetch: async (_input, options) => {
      const range = new Headers(options?.headers).get('Range');
      if (range === 'bytes=8-11') return new Response(new Uint8Array([8, 9, 10, 11]), {
        status: 206, headers: { 'Content-Range': 'bytes 8-11/65536' },
      });
      assert.equal(range, 'bytes=0-65535');
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(4096)); },
        cancel() { releases++; release(); },
      }), { status: 206, headers: { 'Content-Range': 'bytes 0-65535/65536' } });
    },
  } });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => {
    proxy.closeAllConnections();
    return new Promise(resolve => proxy.close(() => resolve(undefined)));
  });
  const address = proxy.address();
  assert.ok(address && typeof address === 'object');
  const url = await buildSignedProxyUrl({ proxyBaseUrl: `http://127.0.0.1:${address.port}`,
    upstreamUrl: 'https://cdn.example.net/movie.mkv', signingSecret: SIGN_SECRET });
  const first = await fetch(url, { headers: { Range: 'bytes=0-65535' }, signal: t.signal });
  assert.equal(first.status, 206);
  assert.equal(first.headers.get('Content-Length'), '65536');
  const reader = first.body?.getReader();
  assert.ok(reader);
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  await cancelled;
  const next = await fetch(url, { headers: { Range: 'bytes=8-11' }, signal: t.signal });
  assert.equal(next.status, 206);
  assert.equal(next.headers.get('Content-Length'), '4');
  assert.deepEqual(new Uint8Array(await next.arrayBuffer()), new Uint8Array([8, 9, 10, 11]));
  assert.equal(releases, 1);
});

test('a mounted issuer and delivery path honor both source profiles and login revocation over HTTP', async t => {
  const mount = await profileMount(t);
  const env = {
    ...mount.config, PROXY_SIGNING_SECRET: SIGN_SECRET, PROXY_SEALING_SECRET: SEAL_SECRET,
    ALLOW_PRIVATE_UPSTREAM: true, ALLOWED_ORIGINS: 'https://player.example',
  };
  const proxy = createNodeProxyServer({ env });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const address = proxy.address();
  assert.ok(address && typeof address === 'object');
  await mount.verify('http://127.0.0.1:' + address.port, env);
});

test('Node HTTP server adapter handles streaming GET and HEAD requests end-to-end', async () => {
  const payload = new TextEncoder().encode('0123456789abcdefghijklmnopqrstuvwxyz');
  const proxyServer = createNodeProxyServer({
    env: {
      PROXY_SIGNING_SECRET: SIGN_SECRET,
      ALLOWED_ORIGINS: '*',
      nowEpochSeconds: () => 5000,
      upstreamFetch: async (_input, init) => {
        const method = init?.method ?? 'GET';
        return new Response(method === 'HEAD' ? null : payload, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(payload.byteLength),
            'Accept-Ranges': 'bytes',
            ETag: '"test-etag"',
          },
        });
      },
    },
  });

  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const addr = proxyServer.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const signed = await buildSignedProxyUrl({
      proxyBaseUrl: baseUrl,
      upstreamUrl: 'https://cdn.example.net/archive.cbz',
      signingSecret: SIGN_SECRET,
      nowEpochSeconds: 5000,
    });

    const headRes = await fetch(signed, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('Content-Length'), String(payload.byteLength));
    assert.equal(headRes.headers.get('ETag'), '"test-etag"');
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    const getRes = await fetch(signed);
    assert.equal(getRes.status, 200);
    const body = concatUint8Arrays([new Uint8Array(await getRes.arrayBuffer())], payload.byteLength);
    assert.deepEqual(body, payload);
  } finally {
    await new Promise(resolve => proxyServer.close(() => resolve(undefined)));
  }
});
