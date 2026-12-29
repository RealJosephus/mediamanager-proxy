// @ts-check

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSignedProxyUrl, stripMatroskaClusterBuffer } from '../src/index.mjs';
import { makeCluster, makeSimpleBlock, makeSubtitleBlockGroup } from './cluster-window.mjs';
import { profileMount } from './profile-mount.mjs';

const signingSecret = crypto.randomUUID(), sealingSecret = crypto.randomUUID();
const player = 'https://player.example';
const env = {
  HOST: '127.0.0.1', PORT: '0', PROXY_SIGNING_SECRET: signingSecret, PROXY_SEALING_SECRET: sealingSecret,
  ALLOW_PRIVATE_UPSTREAM: 'true', ALLOWED_ORIGINS: player, CLIENT_PROXY_PUBLIC_URL: '', CLIENT_PROXY_PROFILES: '',
};
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('build-manifest.json', root), 'utf8'));
const binaries = resolve('tools/test-runtimes/node_modules');
const listeners = [
  { runtime: 'node', executable: process.execPath, args: [] },
  { runtime: 'deno', executable: resolve(binaries, '@deno/linux-x64-glibc/deno'),
    args: ['run', '--no-prompt', '--no-config', '--allow-net=127.0.0.1', '--allow-env=' + Object.keys(env).join(',')] },
  { runtime: 'bun', executable: resolve(binaries, '@oven/bun-linux-x64/bin/bun'), args: ['run', '--bun'] },
];

const cluster = makeCluster(417, [
  makeSimpleBlock(1, 0, 192 * 1024, 17), makeSimpleBlock(2, 0, 256 * 1024, 23),
  makeSubtitleBlockGroup(3, 10, 'subtitle'), makeSimpleBlock(1, 37, 256 * 1024, 42),
], { withCrcAndPrevSize: true });
const leading = 513;
const audioOnly = makeCluster(400, [makeSimpleBlock(2, 0, 128, 23)]);
const media = new Uint8Array(leading + cluster.length + 127).fill(11);
media.set(audioOnly, leading - audioOnly.length);
media.set(cluster, leading);
const bounds = leading + '-' + (leading + cluster.length - 1);
const validator = '"origin-v1"';
const multipartRange = 'bytes=400-843,-127';
const multipartType = 'multipart/byteranges; boundary=media';
const multipart = Buffer.concat([
  Buffer.from('--media\r\nContent-Range: bytes 400-843/' + media.length + '\r\n\r\n'),
  media.subarray(400, 844),
  Buffer.from('\r\n--media\r\nContent-Range: bytes ' + (media.length - 127) + '-' + (media.length - 1) + '/' + media.length + '\r\n\r\n'),
  media.subarray(-127),
  Buffer.from('\r\n--media--\r\n'),
]);

for (const { runtime, executable, args } of listeners) {
  test(runtime + ' streams the packaged listener with sealed headers, native ranges and cancellable Cluster windows',
    { timeout: 45_000 }, async t => {
      const abandoned = new Map(['/redirect', '/shifted', '/changed', '/cancel', '/stalled']
        .map(path => /** @type {const} */ ([path, new AbortController()])));
      const finish = new Map(['/overflow', '/disconnect', '/chunked'].map(path => /** @type {const} */ ([path, new AbortController()])));
      let requests = 0;
      const source = createServer((request, response) => {
        requests++;
        const combined = request.headers.range === 'bytes=400-610,600-843';
        const beyond = request.headers.range === 'bytes=' + media.length + '-,' + (media.length + 10) + '-';
        const range = /^bytes=(\d+)-(\d+)$/u.exec(combined ? 'bytes=400-843' : request.headers.range ?? '');
        const path = request.url ?? '';
        const closed = abandoned.get(path), tail = finish.get(path);
        if (request.headers.cookie !== 'session=test-only' || request.headers['if-range'] !== validator
          || request.headers.referer !== 'https://drive.example/' || path !== '/media' && !closed && !tail) {
          response.writeHead(400).end();
          return;
        }
        if (beyond) {
          response.writeHead(416, { 'Content-Range': 'bytes */' + media.length, ETag: validator }).end('private diagnostics');
          return;
        }
        if (request.headers.range === multipartRange) {
          response.writeHead(206, { 'Content-Type': multipartType, 'Content-Length': multipart.length, ETag: validator });
          if (request.method === 'HEAD') { response.end(); return; }
          response.write(multipart.subarray(0, 3));
          response.end(multipart.subarray(3));
          return;
        }
        if (!range) { response.writeHead(400).end(); return; }
        const start = Number(range[1]), end = Number(range[2]), bytes = media.subarray(start, end + 1);
        // Keep these responses open indefinitely. Only the proxy can close
        // their sockets, including the previous hop of a successful redirect.
        if (closed) response.once('close', () => closed.abort());
        if (path === '/redirect') {
          response.writeHead(302, { Location: '/media' });
          response.write('redirecting');
          return;
        }
        if (path === '/shifted' || path === '/changed') {
          const shift = path === '/shifted' ? 1 : 0;
          response.writeHead(206, { 'Content-Range': 'bytes ' + (start + shift) + '-' + (end + shift) + '/' + media.length,
            'Content-Type': 'video/x-matroska', ETag: path === '/changed' ? '"origin-v2"' : validator });
          response.write(bytes.subarray(0, 128));
          return;
        }
        response.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + media.length,
          'Content-Type': 'video/x-matroska', ...(!tail && { 'Content-Length': bytes.length }), ETag: validator });
        if (request.method === 'HEAD') { response.end(); return; }
        if (tail) {
          tail.signal.addEventListener('abort', () => {
            if (request.url === '/disconnect') response.destroy();
            else if (request.url === '/overflow') response.end(Uint8Array.of(0xff));
            else response.end();
          }, { once: true });
          response.write(bytes);
          return;
        }
        if (closed) {
          // A streaming listener must deliver the first video block without
          // waiting for the rest and cancel this outstanding origin read.
          response.write(bytes.subarray(0, 160 * 1024));
          return;
        }
        response.write(bytes.subarray(0, 3));
        response.end(bytes.subarray(3));
      });
      source.listen(0, '127.0.0.1');
      t.after(() => { source.closeAllConnections(); source.close(); });
      await once(source, 'listening');
      const address = source.address();
      assert.ok(address && typeof address !== 'string');
      const upstream = 'http://127.0.0.1:' + address.port;
      const entry = fileURLToPath(new URL(manifest.entryPoints[runtime], root));
      const mount = await profileMount(t);
      const child = spawn(executable, [...args, entry], { cwd: root, env: { ...env, ...mount.config, DENO_NO_UPDATE_CHECK: '1' } });
      const exit = once(child, 'close');
      t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await exit; });
      const log = createInterface({ input: child.stdout });
      let error = '';
      child.stderr.on('data', chunk => { error += String(chunk).slice(0, 512); });
      const line = await Promise.race([once(log, 'line').then(([text]) => String(text)), exit.then(() => '')]);
      assert.match(line, /^MediaManager Proxy \((node|deno|bun)\) listening on http:\/\/127\.0\.0\.1:\d+$/u, runtime + ' failed to start: ' + error);
      assert.ok(line.includes('(' + runtime + ')'), 'The listener must run on the selected runtime');
      const base = line.split(' ').pop() + '/library/';
      await mount.verify(base);
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(25_000)]);
      const health = await fetch(base + 'health', { signal });
      assert.equal(health.status, 200);
      await health.arrayBuffer();
      const headers = { Origin: player, 'If-Range': validator };
      /** @param {string} path */
      const sign = path => buildSignedProxyUrl({
        proxyBaseUrl: base, upstreamUrl: upstream + path, signingSecret, sealingSecret, origin: player,
        sealUpstreamUrl: true, upstreamHeaders: { Cookie: 'session=test-only', Referer: 'https://drive.example/' },
        keepTracks: [1, 3],
      });
      const url = await sign('/media');
      const denied = await fetch(url, { signal, headers: { Origin: 'https://other.example' } });
      assert.equal(denied.status, 403);
      await denied.arrayBuffer();
      const window = url + '&window=' + bounds;
      const mixed = await fetch(window, { signal, headers: { ...headers, Range: 'bytes=1-9' } });
      assert.equal(mixed.status, 400);
      await mixed.arrayBuffer();
      assert.equal(requests, 0);
      for (const method of ['GET', 'HEAD']) {
        const end = await fetch(url, { method, signal, headers: { ...headers,
          Range: 'bytes=' + media.length + '-,' + (media.length + 10) + '-' } });
        assert.equal(end.status, 416);
        assert.equal(end.headers.get('Content-Range'), 'bytes */' + media.length);
        assert.equal(await end.text(), '');
        const parts = await fetch(url, { method, signal, headers: { ...headers, Range: multipartRange } });
        assert.equal(parts.status, 206);
        assert.equal(parts.headers.get('Content-Type'), multipartType);
        assert.equal(parts.headers.get('Content-Length'), String(multipart.length));
        assert.equal(parts.headers.get('ETag'), validator);
        assert.deepEqual(Buffer.from(await parts.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : multipart);
      }
      for (const method of ['GET', 'HEAD']) for (const range of ['bytes=400-843', 'bytes=400-610,600-843']) {
        const response = await fetch(url, { method, signal, headers: { ...headers, Range: range } });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('Content-Range'), 'bytes 400-843/' + media.length);
        assert.equal(response.headers.get('Content-Length'), '444', runtime + ' ' + method + ' range length');
        assert.equal(response.headers.get('ETag'), validator);
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), method === 'HEAD' ? new Uint8Array() : media.slice(400, 844));
      }
      for (const [path, tail] of finish) {
        const response = await fetch(await sign(path), { signal, headers: { ...headers, Range: 'bytes=' + bounds } });
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('Content-Length'), String(cluster.byteLength));
        const reader = response.body?.getReader();
        assert.ok(reader);
        const first = await reader.read();
        assert.ok(first.value?.length);
        // The source has sent every promised byte but has not ended the chunked message.
        tail.abort();
        const chunks = [first.value];
        const drain = async () => {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return;
            chunks.push(chunk.value);
          }
        };
        if (path === '/chunked') {
          await drain();
          assert.deepEqual(new Uint8Array(Buffer.concat(chunks)), cluster);
        } else {
          await assert.rejects(drain(), /terminated|closed|reset|aborted/i);
          assert.ok(Buffer.concat(chunks).length < cluster.length);
          signal.throwIfAborted();
        }
      }
      for (const sparse of [false, true]) {
        const response = await fetch(window + (sparse ? '&layout=sparse' : ''), { headers, signal });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('Access-Control-Allow-Origin'), player);
        assert.equal(response.headers.get('X-Stream-Window-Layout'), sparse ? 'sparse' : null);
        assert.equal(response.headers.get('X-Stream-Window-Range'), 'bytes ' + bounds + '/' + media.length);
        assert.equal(response.headers.get('X-Stream-Source-ETag'), validator);
        assert.equal(response.headers.get('X-Stream-Keep-Tracks'), '1,3');
        const expected = stripMatroskaClusterBuffer(cluster, [1, 3], { preserveOffsets: sparse }).output;
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), expected);
        const previous = await fetch(url + '&window=' + (leading - audioOnly.length) + '-' + (leading - 1)
          + (sparse ? '&layout=sparse' : ''), { headers, signal });
        assert.equal(previous.status, 200);
        const shell = stripMatroskaClusterBuffer(audioOnly, [1, 3], { preserveOffsets: sparse });
        assert.equal(shell.stats.clustersEmitted, 1);
        assert.equal(shell.stats.retainedBlocks, 0);
        assert.deepEqual(new Uint8Array(await previous.arrayBuffer()), shell.output);
      }
      for (const [path, closed] of abandoned) {
        const controller = new AbortController();
        const raw = path === '/changed' || path === '/stalled';
        const pending = await fetch(await sign(path) + (raw ? '' : '&window=' + bounds + '&layout=sparse'), {
          headers: raw ? { ...headers, Range: 'bytes=' + bounds } : headers,
          signal: AbortSignal.any([signal, controller.signal]),
        });
        if (path === '/redirect') {
          assert.equal(pending.status, 200);
          const expected = stripMatroskaClusterBuffer(cluster, [1, 3], { preserveOffsets: true }).output;
          assert.deepEqual(new Uint8Array(await pending.arrayBuffer()), expected);
        } else if (path === '/shifted' || path === '/changed') {
          assert.equal(pending.status, 502);
          await pending.arrayBuffer();
        } else {
          assert.equal(pending.status, raw ? 206 : 200);
          const reader = pending.body?.getReader();
          assert.ok(reader && (await reader.read()).value?.length);
          assert.equal(closed.signal.aborted, false, 'Origin must stay open while the consumer is reading');
          if (path === '/cancel') controller.abort();
          else {
            // Exercise the packaged listener's real fifteen-second read deadline.
            await assert.rejects(async () => {
              while (!(await reader.read()).done) { /* drain the delivered prefix */ }
            }, /terminated|closed|reset|aborted/i);
          }
        }
        if (!closed.signal.aborted) await once(closed.signal, 'abort', {
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        signal.throwIfAborted();
      }
      // Eight native reads, four indexed windows and one successful redirect target.
      assert.equal(requests, 13 + finish.size + abandoned.size);
    });
}
