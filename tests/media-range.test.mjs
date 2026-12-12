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
    assert.equal((await valid.arrayBuffer()).byteLength, method === 'HEAD' ? 0 : 4);
  }
  for (const count of [3, 5]) {
    const broken = await reply('GET', 'bytes 8-11/16', '"current"', count);
    await assert.rejects(broken.arrayBuffer(), /media range/);
  }
});
