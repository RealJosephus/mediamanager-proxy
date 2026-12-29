// @ts-check

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { stripMatroskaClusterBuffer } from '../src/index.mjs';
import { makeCluster, makeSimpleBlock, makeSubtitleBlockGroup } from './cluster-window.mjs';

const cluster = makeCluster(2000, [
  makeSimpleBlock(1, 0, 9000, 33), makeSimpleBlock(2, 0, 1024, 77), makeSimpleBlock(3, 0, 32768, 99),
  makeSubtitleBlockGroup(4, 930, 'First caption'),
]);
const version = '"source-1"';
const media = 'Videos/movie/stream';
const origin = 'https://player.example';
const roots = { jellyfin: '/jellyfin', emby: '/library%3F1/emby' };
const delivery = '/delivery%23edge';

/** Mount the packaged listener on two API roots and a public delivery
 * path. Preserve the external Host through the same HTTP reverse proxy.
 * @param {import('node:test').TestContext} t */
export async function profileMount(t) {
  let base = '', target = '', active = true;
  /** @type {(() => void) | undefined} */
  let onAccount;
  const token = crypto.randomUUID();
  /** @type {string[]} */
  const calls = [];
  const gateway = createServer((req, res) => {
    const url = new URL(req.url ?? '/', base);
    if (url.pathname.endsWith('/mediamanager-proxy/tickets') || url.pathname === delivery + '/stream') {
      const forwarded = request(new URL(url.pathname + url.search, target), {
        method: req.method, headers: req.headers,
      }, reply => { res.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(res); });
      forwarded.on('error', () => res.destroy());
      res.on('close', () => { if (!res.writableEnded) forwarded.destroy(); });
      req.pipe(forwarded);
      return;
    }
    const emby = url.pathname.startsWith(roots.emby + '/');
    if (!emby && !url.pathname.startsWith(roots.jellyfin + '/')) { res.writeHead(404).end(); return; }
    const action = url.pathname.slice((emby ? roots.emby : roots.jellyfin).length + 1);
    calls.push(action);
    req.resume();
    if (!active || req.headers['x-emby-token'] !== token || req.headers.cookie) {
      res.writeHead(401).end('private session details');
      return;
    }
    if (action === 'Sessions' && emby) {
      res.end(JSON.stringify([{ UserId: 'viewer', DeviceId: url.searchParams.get('DeviceId'), Client: 'MediaManager Proxy' }]));
      return;
    }
    if (action === (emby ? 'Users/viewer' : 'Users/Me')) {
      onAccount?.();
      res.end(JSON.stringify({ Id: 'viewer', Policy: { EnableMediaPlayback: true } }));
      return;
    }
    if (action === 'Items/movie/PlaybackInfo' && req.method === 'POST' && url.searchParams.get('AudioStreamIndex') === '1') {
      res.end(JSON.stringify({ MediaSources: [{ Id: 'edition', Type: 'Grouping', Container: 'mkv', SupportsDirectPlay: true,
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'flac' },
          { Type: 'Audio', Index: 2, Codec: 'aac' }, { Type: 'Subtitle', Index: 3 }] }] }));
      return;
    }
    if (action === media && url.searchParams.get('MediaSourceId') === 'edition' && url.searchParams.get('Static') === 'true'
      && req.headers['if-range'] === version && req.headers.range === 'bytes=100-' + (99 + cluster.length)
      && req.headers['user-agent']?.startsWith(emby ? 'Emby/' : 'Jellyfin for Android/')) {
      res.writeHead(206, { 'Content-Range': 'bytes 100-' + (99 + cluster.length) + '/' + (100 + cluster.length),
        'Content-Type': 'video/x-matroska', ETag: version });
      res.write(cluster.subarray(0, 3));
      res.end(cluster.subarray(3));
      return;
    }
    res.writeHead(400).end();
  });
  gateway.listen(0, '127.0.0.1');
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  await once(gateway, 'listening');
  const address = gateway.address();
  assert.ok(address && typeof address !== 'string');
  base = 'http://127.0.0.1:' + address.port;
  const profiles = Object.entries(roots).map(([kind, path]) => ({
    kind, source: base + path, userId: 'viewer', revision: 'active',
  }));
  const config = { CLIENT_PROXY_PUBLIC_URL: base + delivery, CLIENT_PROXY_PROFILES: JSON.stringify(profiles) };
  /** @param {string} listener @param {import('../src/proxy-handler.mjs').ProxyEnv} [embedded] */
  async function verify(listener, embedded) {
    target = listener;
    const signal = AbortSignal.any([t.signal, AbortSignal.timeout(10000)]);
    for (const { kind, source } of profiles) {
      calls.length = 0;
      active = true;
      const issuer = source + '/mediamanager-proxy/tickets';
      const preflight = await fetch(issuer, { method: 'OPTIONS', signal, headers: { Origin: origin,
        'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,x-emby-token' } });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin);
      assert.match(preflight.headers.get('Access-Control-Allow-Headers') ?? '', /x-emby-token/i);
      assert.equal(calls.length, 0);
      const mint = () => fetch(issuer, { method: 'POST', signal,
        headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Emby-Token': token, Cookie: 'browser=session' },
        body: JSON.stringify({ itemId: 'movie', userId: 'viewer', mediaSourceId: 'edition', playSessionId: 'playing',
          deviceId: 'device', audioStreamIndex: 1, audioStreamIndices: [1, 2],
          directPlayProfile: { Container: 'mkv', VideoCodec: 'h264', AudioCodec: 'flac' } }),
      });
      const identity = kind === 'emby' ? ['Sessions', 'Users/viewer'] : ['Users/Me'];
      if (embedded) {
        // The account check already reached the LAN. A policy reload must
        // prevent the next hop from presenting the same source credential.
        onAccount = () => { embedded.ALLOW_PRIVATE_UPSTREAM = false; };
        const denied = await mint();
        assert.equal(denied.status, 403);
        assert.equal(await denied.text(), '');
        assert.deepEqual(calls, identity);
        calls.length = 0;
        onAccount = undefined;
        embedded.ALLOW_PRIVATE_UPSTREAM = true;
      }
      const issued = await mint();
      assert.equal(issued.status, 200, kind + ' ' + calls.join(', '));
      const { endpoint, audioStreamIndices } = await issued.json();
      assert.deepEqual(audioStreamIndices, [1, 2]);
      assert.equal(endpoint.split('?')[0], base + delivery + '/stream');
      assert.equal(endpoint.includes(token), false);
      const headers = { Origin: origin, 'If-Range': version, Cookie: 'browser=session' };
      const read = () => fetch(endpoint + '&window=100-' + (99 + cluster.length) + '&layout=sparse&keepTracks=1,2,4',
        { headers, signal });
      const response = await read();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(response.headers.get('X-Stream-Source-ETag'), version);
      assert.equal(response.headers.get('X-Stream-Strip-Mode'), 'client-proxy');
      const expected = stripMatroskaClusterBuffer(cluster, [1, 2, 4], { preserveOffsets: true }).output;
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), expected);
      if (embedded) {
        embedded.ALLOW_PRIVATE_UPSTREAM = 'false';
        const blocked = await read();
        assert.equal(blocked.status, 403);
        await blocked.arrayBuffer();
        assert.deepEqual(calls, [...identity, 'Items/movie/PlaybackInfo', media]);
        embedded.ALLOW_PRIVATE_UPSTREAM = 'true';
      }
      active = false;
      for (const denied of [await read(), await mint()]) {
        assert.equal(denied.status, 401);
        assert.equal(denied.headers.get('Cache-Control'), 'private, no-store');
        assert.equal(await denied.text(), '');
      }
      assert.deepEqual(calls, [...identity, 'Items/movie/PlaybackInfo', media, media, identity[0]]);
    }
  }
  return { config, verify };
}
