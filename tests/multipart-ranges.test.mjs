// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSignedProxyUrl, createProxyFetchHandler } from '../src/index.mjs';

const secret = 'multipart-response-signing-key';
const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
  upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1, 2] });
const handle = createProxyFetchHandler();
const type = 'multipart/byteranges; boundary="A,B"';
const tag = '"media-v1"';
const date = 'Sun, 06 Nov 1994 08:49:37 GMT';
const end = '--A,B--';

/** @param {string} range @param {string} contents */
function part(range, contents, extra = '') {
  return '--A,B\r\nContent-Type: video/x-matroska\r\n' + extra + 'Content-Range: bytes ' + range + '\r\n\r\n' + contents + '\r\n';
}

/** @param {string} range @param {BodyInit | null} body @param {number} [length] */
async function relay(range, body, length, method = 'GET') {
  const response = await handle(new Request(address, { method, headers: { Range: range, 'If-Range': tag } }), {
    PROXY_SIGNING_SECRET: secret,
    upstreamFetch: async (url, init) => {
      assert.equal(new Headers(init?.headers).get('Range'), range);
      return new Response(body, { status: 206, headers: { 'Content-Type': type,
        ETag: tag, 'Last-Modified': date, ...(length !== undefined && { 'Content-Length': String(length) }) } });
    },
  });
  return response;
}

/** @param {string} content */
function split(content) {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at === content.length) controller.close();
      else controller.enqueue(Uint8Array.of(content.charCodeAt(at++)));
    },
  }, { highWaterMark: 0 });
}

const first = part('0-1/8', 'ab'), second = part('4-5/8', 'ef');

test('multipart media preserves split MIME framing, binary payloads, suffixes and large offsets', async () => {
  for (const [range, document] of [
    ['bytes=0-1,4-5', first + second + end],
    ['bytes=0-1,4-5', first.replace('video/x-matroska', 'video/x-matroska; note="video, text/html; preview"') + second + end],
    ['bytes=0-1,4-5', '\r\n' + second + first + end + ' \t\r\n'],
    ['bytes=0-1,4-5', 'preamble\r\n' + first + second + end + '\r\nepilogue'],
    ['bytes=0-1,4-5', part('4-5/*', 'ef') + part('0-1/*', 'ab') + end],
    ['bytes=0-1,6-,9-10', part('6-7/8', 'gh') + first + end],
    ['bytes=15-99,0-1,-2', part('6-7/8', 'gh', 'Content-Length: 02\r\nETag: ' + tag + '\r\n') + first + end],
    ['bytes=0-1,1-2,4-5', part('0-2/8', 'abc') + second + end],
    ['bytes=0-1,1-2,4-5', first + part('1-2/8', 'bc') + second + end],
    ['bytes=0-1,1-2,2-3', part('0-3/8', 'abcd') + end],
    ['bytes=0-1,0-1,4-5', first + second + first + end],
    ['bytes=-4,6-12', part('6-7/8', 'gh') + part('4-7/8', 'efgh') + end],
    ['bytes=0-1,1-2,2-3', part('2-3/*', 'cd') + part('0-2/8', 'abc') + end],
    ['bytes=0-1,4-12', part('0-1/20', 'ab') + part('4-12/20', '\r\n--A,B\r\n') + end],
    ['bytes=9007199254740993-9007199254740994,-1', part('9007199254740993-9007199254740994/9007199254740997', 'ab')
      + part('9007199254740996-9007199254740996/9007199254740997', 'z') + end],
  ]) {
    for (const length of [undefined, document.length]) {
      const response = await relay(range, split(document), length);
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('Content-Type'), type);
      assert.equal(response.headers.get('Content-Length'), length ? String(length) : null);
      assert.equal(response.headers.get('ETag'), tag);
      assert.equal(await response.text(), document);
    }
  }
});

test('a multipart relay limits repeated bytes to the overlaps in the actual request', async () => {
  for (const [range, document] of [
    // Both responses cover exactly 0-5 in two parts with eight bytes.
    // Only 2 and 3 were requested twice, never 0 or 1.
    ['bytes=0-3,2-5', part('0-5/8', 'abcdef') + first + end],
    ['bytes=0-3,2-5', second + part('0-5/8', 'abcdef') + end],
    ['bytes=0-1,2-3', part('0-3/8', 'abcd') + first + end],
    ['bytes=-4,6-12', part('4-7/8', 'efgh') + second + end],
    ['bytes=0-3,2-5', part('0-5/*', 'abcdef') + first + end],
    ['bytes=9007199254740993-9007199254740996,-4',
      part('9007199254740993-9007199254740998/9007199254740999', 'abcdef')
      + part('9007199254740997-9007199254740998/9007199254740999', 'ef') + end],
  ]) {
    for (const length of [undefined, document.length]) {
      const response = await relay(range, split(document), length);
      assert.equal(response.status, 206);
      await assert.rejects(response.arrayBuffer(), /multipart/iu, range);
    }
  }
});

test('an oversized coalesced part is rejected before pulling its payload', async () => {
  let reads = 0, cancelled = false;
  const prefix = part('0-3/8', 'abcd') + '--A,B\r\nContent-Range: bytes 0-3/8\r\n\r\n';
  const raw = new ReadableStream({
    pull(controller) {
      if (++reads === 1) controller.enqueue(new TextEncoder().encode(prefix));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const response = await relay('bytes=0-1,2-3', raw);
  await assert.rejects(response.arrayBuffer(), /Unexpected multipart byte range/u);
  assert.equal(reads, 1);
  assert.equal(cancelled, true);
});

test('malformed, shifted, transformed or incomplete multipart reads cannot finish successfully', async () => {
  for (const document of [
    '', first + end, first + first + end, first + second + first + end, first + second,
    first + second + end + '\r', first + second + '--a,b--\r\n', first + second + '--A,B-',
    first + part('4-5/9', 'ef') + end, first + part('3-4/8', 'de') + end, part('0-5/8', 'abcdef') + end,
    part('0-1/8', 'a') + second + end, part('0-1/8', 'abc') + second + end, first + part('4-4/8', 'e') + end,
    part('0-1/8', 'ab', 'Content-Length: 3\r\n') + second + end,
    part('0-1/8', 'ab', 'Content-Range: bytes 0-1/8\r\n') + second + end,
    part('0-1/8', 'ab', 'Content-Encoding: gzip\r\n') + second + end,
    part('0-1/8', 'ab', 'Content-Transfer-Encoding: base64\r\n') + second + end,
    part('0-1/8', 'ab', 'X-Stream-Window-Layout: sparse\r\n') + second + end,
    part('0-1/8', 'ab', 'ETag: "media-v2"\r\n') + second + end,
    part('0-1/8', 'ab', 'Last-Modified: Sun, 06 Nov 1994 08:49:36 GMT\r\n') + second + end,
    first + second.replace('Content-Range:', 'Range:') + end,
    first + second.replace('video/x-matroska', 'application/problem+json') + end,
    first + second.replace('video/x-matroska', 'application/vnd.api+json') + end,
    first + second.replace('video/x-matroska', 'video/x-matroska\r\nContent-Type: audio/aac') + end,
    first + second.replace('video/x-matroska', 'video/x-matroska; note="one,two", video/webm') + end,
    first + second.replace('Content-Range:', '\nContent-Range:') + end,
    first + second.replace('Content-Range:', 'X-Text: ' + 'x'.repeat(16 * 1024) + '\r\nContent-Range:') + end,
  ]) {
    const response = await relay('bytes=0-1,4-5', document);
    assert.equal(response.status, 206);
    await assert.rejects(response.arrayBuffer(), /multipart/iu, document.slice(0, 256));
  }
  for (const method of ['GET', 'HEAD']) assert.equal((await relay('bytes=0-1,4-5', null, 0, method)).status, 502);
  for (const length of [-1, 1]) {
    const document = first + second + end;
    await assert.rejects((await relay('bytes=0-1,4-5', split(document), document.length + length)).arrayBuffer(), /media range/u);
  }
});

test('the relay checks split part headers before exposing data and never reads ahead of the consumer', async () => {
  let reads = 0, cancelled = false;
  const frame = new Uint8Array(512 * 1024).fill(0xff);
  const header = new TextEncoder().encode('--A,B\r\nContent-Range: bytes 0-' + (frame.length - 1) + '/1048576\r\n\r\n');
  const bad = new TextEncoder().encode('\r\n' + part('900000-900001/1048576', 'xy'));
  const raw = new ReadableStream({
    pull(controller) { controller.enqueue([header, frame, bad][reads++]); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const response = await relay('bytes=0-524287,900001-900002', raw);
  const reader = response.body?.getReader();
  assert.ok(reader);
  assert.equal(reads, 0);
  assert.deepEqual((await reader.read()).value, header);
  assert.equal(reads, 1);
  assert.equal((await reader.read()).value?.buffer, frame.buffer);
  assert.equal(reads, 2);
  await assert.rejects(reader.read(), /Unexpected multipart byte range/u);
  assert.equal(reads, 3);
  assert.equal(cancelled, true);
  assert.equal(raw.locked, false);
});
