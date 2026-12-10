// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSignedProxyUrl,
  concatUint8Arrays,
  fromBase64Url,
  isPrivateOrLoopbackHost,
  sealUpstreamHeaders,
  signProxyTicket,
  unsealUpstreamHeaders,
  verifyProxyTicket,
} from '../src/index.mjs';
import { createNodeProxyServer } from '../src/node-server.mjs';
import worker from '../src/worker.mjs';

const SIGN_SECRET = 'test-signing-secret-32-chars-minimum!!';
const SEAL_SECRET = 'test-sealing-secret-32-chars-minimum!!';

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
    'localhost', 'api.localhost', 'nas.local', 'db.internal',
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.50',
    '169.254.169.254', '100.64.10.2', '0.0.0.0',
    '::1', '[::1]', '[fe80::1]', '[fd12:3456::1]', '[::ffff:127.0.0.1]',
  ]) {
    assert.equal(isPrivateOrLoopbackHost(blocked), true, `Expected ${blocked} to be blocked`);
  }

  for (const allowed of ['cdn.example.com', '1.1.1.1', '93.184.216.34', '172.32.0.1', '[2606:4700:4700::1111]']) {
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
    headers: { Origin: 'https://app.mediamanager.dev' },
  }), env);
  assert.equal(stripRes.status, 200);
  assert.equal(stripRes.headers.get('X-Stream-Strip-Mode'), 'redirect-proxy');
  assert.equal(stripRes.headers.get('X-Stream-Raw-Bytes'), String(clusterBytes.byteLength));
  assert.equal(stripRes.headers.get('X-Stream-Window-Range'), `bytes 0-${clusterBytes.byteLength - 1}/${clusterBytes.byteLength}`);
  for (const header of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag']) assert.equal(stripRes.headers.has(header), false);
  assert.ok(stripRes.headers.get('Access-Control-Expose-Headers')?.includes('Content-Range'));

  const strippedBytes = new Uint8Array(await stripRes.arrayBuffer());
  assert.ok(strippedBytes.byteLength < clusterBytes.byteLength);

  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].headers.get('Referer'), 'https://drive.example.org/');
  assert.equal(upstreamCalls[0].headers.get('Cookie'), 'drive_auth=tok123');
  assert.equal(upstreamCalls[0].headers.get('Host'), null);
  assert.equal(upstreamCalls[0].headers.get('Range'), `bytes=0-${clusterBytes.byteLength - 1}`);

  for (const target of [signedUrl, winUrl.href]) {
    const head = await worker.fetch(new Request(target, { method: 'HEAD' }), env);
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('X-Stream-Raw-Bytes'), String(clusterBytes.byteLength));
    assert.equal(head.headers.get('X-Stream-Keep-Tracks'), '1');
    for (const name of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified', 'Accept-Ranges']) {
      assert.equal(head.headers.has(name), false, name);
    }
    assert.equal(upstreamCalls.at(-1)?.method, 'HEAD');
  }

  // An ordinary Range request keeps the original offsets even with signed track selections.
  const rangeRes = await worker.fetch(new Request(signedUrl, {
    headers: { Range: 'bytes=0-9', Origin: 'https://app.mediamanager.dev' },
  }), env);
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('Content-Range'), `bytes 0-9/${clusterBytes.byteLength}`);
  assert.equal(rangeRes.headers.get('Content-Length'), '10');
  const rawSlice = new Uint8Array(await rangeRes.arrayBuffer());
  assert.deepEqual(rawSlice, clusterBytes.subarray(0, 10));

  const wrongWindow = new URL(winUrl);
  wrongWindow.searchParams.set('window', `0-${clusterBytes.byteLength}`);
  const rejected = await worker.fetch(new Request(wrongWindow), env);
  assert.equal(rejected.status, 502);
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
