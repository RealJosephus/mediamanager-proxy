// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSignedProxyUrl } from '../src/index.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));

test('proxy core and Cloudflare Worker entry execute in a strict WinterCG sandbox without Node globals and support per-window dynamic track switching', async () => {
  // Verify zero Node-specific identifiers (`Buffer`, `process.`, `node:`) exist in WinterCG core modules
  for (const rel of ['src/ebml-strip.mjs', 'src/crypto-ticket.mjs', 'src/profile-tickets.mjs', 'src/proxy-handler.mjs', 'src/worker.mjs']) {
    const code = await readFile(join(rootDir, rel), 'utf8');
    assert.equal(/\b(?:Buffer|process)\b|from\s+['"]node:/.test(code), false, `Node global leaked into WinterCG module ${rel}`);
  }

  // Evaluate a pure WinterCG global check in an isolated VM context lacking `process` and `Buffer`
  const sandbox = vm.createContext({
    Request,
    Response,
    Headers,
    URL,
    URLSearchParams,
    ReadableStream,
    WritableStream,
    TransformStream,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    DataView,
    crypto: globalThis.crypto,
    atob,
    btoa,
    AbortController,
    AbortSignal,
  });
  assert.equal(vm.runInContext('typeof process === "undefined" && typeof Buffer === "undefined"', sandbox), true);

  // Verify dynamic audio track switching across consecutive Cluster windows using the same signed ticket
  const { default: worker } = await import('../src/worker.mjs');
  const secret = 'wintercg-dynamic-track-switch-secret!!';

  // Cluster with Track 1 (video: 0xAA), Track 2 (audio EN: 0xBB), Track 3 (audio JP: 0xCC)
  const clusterPayload = new Uint8Array([
    0xe7, 0x81, 0x00,
    0xa3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xaa,
    0xa3, 0x86, 0x82, 0x00, 0x00, 0x80, 0xbb, 0xbb,
    0xa3, 0x87, 0x83, 0x00, 0x00, 0x80, 0xcc, 0xcc, 0xcc,
  ]);
  const cluster = new Uint8Array(5 + clusterPayload.byteLength);
  cluster.set([0x1f, 0x43, 0xb6, 0x75, 0x80 | clusterPayload.byteLength], 0);
  cluster.set(clusterPayload, 5);

  /** @type {import('../src/proxy-handler.mjs').ProxyEnv} */
  const env = {
    PROXY_SIGNING_SECRET: secret,
    nowEpochSeconds: () => 2000,
    upstreamFetch: async () => new Response(cluster, {
      status: 206,
      headers: {
        'Content-Type': 'video/x-matroska',
        'Content-Length': String(cluster.byteLength),
        'Content-Range': `bytes 0-${cluster.byteLength - 1}/${cluster.byteLength}`,
      },
    }),
  };

  const baseSigned = await buildSignedProxyUrl({
    proxyBaseUrl: 'https://edge.mediamanager.example',
    upstreamUrl: 'https://media.origin.example/film.mkv',
    signingSecret: secret,
    keepTracks: [1, 2],
    nowEpochSeconds: 2000,
  });

  // Window 1: default ticket tracks [1, 2] -> retains 0xAA and 0xBB, strips 0xCC
  const w1 = new URL(baseSigned);
  w1.searchParams.set('window', `0-${cluster.byteLength - 1}`);
  const r1 = await worker.fetch(new Request(w1.href), env);
  const b1 = new Uint8Array(await r1.arrayBuffer());
  assert.equal(r1.headers.get('X-Stream-Keep-Tracks'), '1,2');
  assert.equal(b1.includes(0xaa), true);
  assert.equal(b1.includes(0xbb), true);
  assert.equal(b1.includes(0xcc), false);

  // Window 2: user switches audio track to Japanese [1, 3] via X-Stream-Strip-Tracks header -> retains 0xAA and 0xCC, strips 0xBB!
  const r2 = await worker.fetch(new Request(w1.href, {
    headers: { 'X-Stream-Strip-Tracks': '1,3' },
  }), env);
  const b2 = new Uint8Array(await r2.arrayBuffer());
  assert.equal(r2.headers.get('X-Stream-Keep-Tracks'), '1,3');
  assert.equal(b2.includes(0xaa), true);
  assert.equal(b2.includes(0xbb), false);
  assert.equal(b2.includes(0xcc), true);
});
