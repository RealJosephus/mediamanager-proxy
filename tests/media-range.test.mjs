// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSignedProxyUrl, createProxyFetchHandler, mediaRangeLength } from '../src/index.mjs';

test('single range checks retain exact offsets above 2^53 and handle suffixes and EOF clipping', () => {
  const headers = new Headers({ 'Content-Range': 'bytes 9007199254740993-9007199254740995/9007199254740996' });
  assert.equal(mediaRangeLength('bytes=9007199254740993-', null, headers), 3n);
  assert.equal(mediaRangeLength('bytes=9007199254740992-', null, headers), undefined);
  assert.equal(mediaRangeLength('bytes=9007199254740993-9007199254740996', null, headers), 3n);
  assert.equal(mediaRangeLength('bytes=9007199254740993-9007199254740996', null, headers, { exact: true }), undefined);
  assert.equal(mediaRangeLength('bytes=-3', null, headers), 3n);
  assert.equal(mediaRangeLength('bytes=-4', null, headers), undefined);
  headers.set('Content-Range', 'bytes 0-3/*');
  assert.equal(mediaRangeLength('bytes=0-3', null, headers), 4n);
  assert.equal(mediaRangeLength('bytes=0-3', null, headers, { requireTotal: true }), undefined);
  assert.equal(mediaRangeLength('bytes=0-', null, headers), undefined);
  assert.equal(mediaRangeLength('bytes=-4', null, headers), undefined);
});

test('partial reads require the exact strong tag or the same HTTP last modification date', () => {
  const date = 'Sun, 06 Nov 1994 08:49:37 GMT';
  const headers = new Headers({ 'Content-Range': 'bytes 2-4/10', 'Last-Modified': date, ETag: '"one"' });
  assert.equal(mediaRangeLength('bytes=2-4', date, headers), 3n);
  assert.equal(mediaRangeLength('bytes=2-4', '"one"', headers), 3n);
  for (const bad of [date.replace('37', '38'), 'W/"one"', '"two"', '"one", "two"', 'not-a-date', ''])
    assert.equal(mediaRangeLength('bytes=2-4', bad, headers), undefined);
  headers.delete('Last-Modified');
  assert.equal(mediaRangeLength('bytes=2-4', date, headers), undefined);
});

test('accept only consistent unsatisfied media ranges and discard upstream diagnostics', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) {
    for (const range of ['bytes=16-', 'bytes=9007199254740993-', 'bytes=15-17', 'bytes=-1', 'bytes=1-4']) {
      const result = await handle(new Request(address, { method, headers: { Range: range } }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response('private diagnostics', {
          status: 416, headers: { 'Content-Range': 'bytes */16', 'Content-Length': '19' },
        }),
      });
      const eof = range === 'bytes=16-' || range === 'bytes=9007199254740993-';
      assert.equal(result.status, eof ? 416 : 502);
      assert.equal(result.headers.get('Content-Range'), eof ? 'bytes */16' : null);
      assert.equal(result.headers.get('Content-Length'), null);
      assert.equal(await result.text(), '');
    }
    for (const tag of ['"current"', '"previous"', '']) {
      const result = await handle(new Request(address, { method, headers: { Range: 'bytes=16-', 'If-Range': '"current"' } }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */16', ETag: tag } }),
      });
      assert.equal(result.status, tag === '"current"' ? 416 : 502);
      assert.equal(result.headers.has('Content-Range'), result.status === 416);
    }
  }
});

test('signed raw and Cluster requests discard private storage errors and cancel unread bodies', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) for (const suffix of ['', '&window=0-63']) {
    for (const status of [401, 403, 404, 429, 503]) {
      let cancelled = false;
      const request = new Request(address + suffix, { method, headers: { Origin: 'https://player.example' } });
      const result = await handle(request, {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('private storage document')); },
          cancel() { cancelled = true; },
        }), { status, headers: { 'Content-Type': 'text/html', ETag: '"private"', 'Content-Length': '24' } }),
      });
      assert.equal(cancelled, true);
      assert.equal(result.status, status);
      assert.equal(result.body, null);
      assert.equal(result.headers.get('Access-Control-Allow-Origin'), 'https://player.example');
      for (const name of ['ETag', 'Content-Type', 'Content-Length', 'X-Stream-Window-Range']) {
        assert.equal(result.headers.has(name), false);
      }
    }
  }
});

test('raw GET and HEAD reject incorrect spans and changed editions before forwarding a partial response', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  /** @param {string} method @param {string} span @param {string} tag */
  const reply = (method, span, tag, count = 4) => handle(new Request(address, {
    method, headers: { Range: 'bytes=8-11', 'If-Range': '"current"' },
  }), {
    PROXY_SIGNING_SECRET: secret,
    upstreamFetch: async () => new Response(method === 'HEAD' ? null : new Uint8Array(count), {
      status: 206, headers: { 'Content-Range': span, ETag: tag },
    }),
  });
  for (const method of ['GET', 'HEAD']) {
    assert.equal((await reply(method, 'bytes 8-11/16', '"old"')).status, 502);
    assert.equal((await reply(method, 'bytes 0-3/16', '"current"')).status, 502);
    assert.equal((await reply(method, 'bytes 8-10/16', '"current"')).status, 502);
    const valid = await reply(method, 'bytes 8-11/16', '"current"');
    assert.equal(valid.status, 206);
    assert.equal(valid.headers.get('Content-Length'), '4');
    assert.equal((await valid.arrayBuffer()).byteLength, method === 'HEAD' ? 0 : 4);
  }
  for (const count of [3, 5]) {
    const broken = await reply('GET', 'bytes 8-11/16', '"current"', count);
    await assert.rejects(broken.arrayBuffer(), /media range/);
  }
});
