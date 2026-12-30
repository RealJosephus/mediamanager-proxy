// @ts-check

import assert from 'node:assert/strict';
import { ReadableStream as NodeStream } from 'node:stream/web';
import test from 'node:test';
import * as relay from '@mediamanager/proxy';
import { makeCluster, makeSimpleBlock } from './cluster-window.mjs';
import { buildSignedProxyUrl, confirmsEndOfMedia, createProxyFetchHandler, discardResponse,
  exactMediaBody, fetchForRequest, mediaRangeLength, mediaResponseBody } from '../src/index.mjs';

test('public byte readers consume Node storage iterators and return web streams', async t => {
  const kept = makeSimpleBlock(1, 0, 512, 0x11);
  const cluster = makeCluster(0, [kept, makeSimpleBlock(2, 0, 256, 0x22)]);
  const expected = relay.stripMatroskaClusterBuffer(cluster, [1]);
  const source = () => NodeStream.from([cluster.subarray(0, 7), cluster.subarray(7)]);
  const raw = source(), bounded = source(), filtered = source();
  const read = async (/** @type {ReadableStream<Uint8Array>} */ body) =>
    new Uint8Array(await new Response(body).arrayBuffer());
  assert.deepEqual(await read(relay.mediaResponseBody(raw, t.signal)), cluster);
  assert.deepEqual(await read(relay.exactMediaBody(bounded, BigInt(cluster.length))), cluster);
  const stripped = relay.stripMatroskaBody(filtered, { keepTracks: [1], windowLength: cluster.length });
  assert.deepEqual(await read(relay.mediaResponseBody(stripped, t.signal)), expected.output);
  assert.ok([raw, bounded, filtered, stripped].every(stream => !stream.locked));
});

test('a relay can abandon one open, reject a second response and consume a third independently', { timeout: 5000 }, async () => {
  /** @type {(response: Response) => void} */
  let deliver = () => {};
  /** @type {Promise<Response>} */
  const pending = new Promise(resolve => { deliver = resolve; });
  const first = new AbortController();
  const second = new AbortController();
  let releases = 0, requests = 0;
  const body = () => new ReadableStream({
    cancel() { releases++; return new Promise(() => {}); },
  }, { highWaterMark: 0 });
  const open = (/** @type {AbortSignal} */ signal) => fetchForRequest(async () => {
    requests++;
    if (requests === 1) return pending;
    if (requests === 2) return new Response(body(), { status: 416 });
    return new Response('current');
  }, new URL('https://edge.example/stream'), { signal });
  const late = open(first.signal);
  first.abort(new DOMException('Opening expired', 'TimeoutError'));
  await assert.rejects(late, { name: 'TimeoutError' });
  await assert.rejects(open(first.signal), { name: 'TimeoutError' });
  const rejected = await open(second.signal);
  assert.equal(rejected.status, 416);
  discardResponse(rejected);
  assert.equal(releases, 1);
  const live = await open(second.signal);
  deliver(new Response(body()));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases, 2);
  assert.equal(await live.text(), 'current');
  assert.equal(requests, 3);
});

test('only an outstanding media pull has a deadline and empty chunks cannot renew it', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let releases = 0, pulls = 0;
  const source = new ReadableStream({
    pull(controller) {
      if (++pulls === 1) controller.enqueue(Uint8Array.of(17));
      else if (pulls === 2) controller.enqueue(new Uint8Array());
    },
    cancel() { releases++; return new Promise(() => {}); },
  }, { highWaterMark: 0 });
  const reader = mediaResponseBody(source, t.signal).getReader();
  t.mock.timers.tick(60000);
  assert.equal(pulls, 0);
  assert.deepEqual((await reader.read()).value, Uint8Array.of(17));
  t.mock.timers.tick(60000);
  assert.equal(releases, 0);
  const pending = reader.read();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pulls, 3);
  t.mock.timers.tick(14999);
  assert.equal(releases, 0);
  t.mock.timers.tick(1);
  await assert.rejects(pending, { name: 'TimeoutError' });
  assert.equal(source.locked, false);
  assert.equal(releases, 1);
});

test('a stream opening deadline spans redirects and discards a late storage response', { timeout: 5000 }, async t => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0, cancelled = 0;
  let ready = () => {}, release = () => {};
  const started = new Promise(resolve => { ready = () => resolve(undefined); });
  const delayed = new Promise(resolve => { release = () => resolve(undefined); });
  const pending = createProxyFetchHandler()(new Request(address), {
    PROXY_SIGNING_SECRET: secret,
    upstreamFetch: async (target, options) => {
      if (++reads === 1) {
        t.mock.timers.tick(8000);
        return new Response(null, { status: 302, headers: { Location: '/second' } });
      }
      assert.equal(String(target), 'https://media.example/second');
      ready();
      await delayed;
      assert.equal(options?.signal?.aborted, true);
      return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 302, headers: { Location: '/third' } });
    },
  });
  await started;
  t.mock.timers.tick(2000);
  assert.equal((await pending).status, 504);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
  assert.equal(reads, 2);
});

test('signed media stays private across origins and keeps only the requested range after leaving storage', async () => {
  const secret = 'signed-redirect-signing-key', player = 'https://player.example';
  const source = 'https://media.example/video', target = 'https://cdn.example/file';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: source, signingSecret: secret, sealUpstreamUrl: true, origin: player,
    upstreamHeaders: { Cookie: 'sealed=session', Authorization: 'Bearer sealed', Referer: 'https://drive.example/',
      'X-Account': 'sealed' } });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) {
    /** @type {Request[]} */
    const calls = [];
    /** @type {import('../src/proxy-handler.mjs').ProxyEnv} */
    const env = {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async (targetUrl, options) => {
        const request = new Request(targetUrl, options);
        calls.push(request);
        if (calls.length === 1) return Response.redirect(source + '/start', 307);
        if (calls.length === 2) return Response.redirect(target, 302);
        if (calls.length === 3) return Response.redirect(source + '/end', 308);
        return new Response(method === 'HEAD' ? null : 'abc', {
          status: 206, headers: { 'Content-Range': 'bytes 1-3/6', ETag: '"v1"', 'Cache-Control': 'public, max-age=3600' },
        });
      },
    };
    const headers = { Origin: player, Range: 'bytes=1-3', 'If-Range': '"v1"', Cookie: 'player=session',
      Authorization: 'Bearer player', 'X-Account': 'player' };
    const ticket = new URL(address).searchParams.get('ticket');
    for (const suffix of ['&ticket=' + ticket, '&ticket=', '&ticket=ambiguous']) {
      const bad = await handle(new Request(address + suffix, { method, headers }), env);
      assert.equal(bad.status, 400);
      assert.equal(bad.headers.get('Cache-Control'), 'private, no-store');
    }
    const denied = await handle(new Request(address, { method, headers: { ...headers, Origin: 'https://other.example' } }), env);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(denied.headers.get('Vary'), 'Origin');
    assert.equal(denied.headers.has('Access-Control-Allow-Origin'), false);
    assert.equal(calls.length, 0);
    const response = await handle(new Request(address, { method, headers }), env);
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.equal(response.headers.get('Vary'), 'Origin');
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), player);
    assert.equal(await response.text(), method === 'HEAD' ? '' : 'abc');
    assert.deepEqual(calls.map(request => request.url), [source, source + '/start', target, source + '/end']);
    for (const [hop, request] of calls.entries()) {
      assert.equal(request.method, method);
      assert.equal(request.redirect, 'manual');
      assert.equal(request.credentials, 'omit');
      assert.equal(request.cache, 'no-store');
      assert.equal(request.headers.get('Cookie'), hop < 2 ? 'sealed=session' : null);
      assert.equal(request.headers.get('Authorization'), hop < 2 ? 'Bearer sealed' : null);
      assert.equal(request.headers.get('Referer'), hop < 2 ? 'https://drive.example/' : null);
      assert.equal(request.headers.get('X-Account'), hop < 2 ? 'sealed' : null);
      assert.equal(request.headers.get('Range'), 'bytes=1-3');
      assert.equal(request.headers.get('If-Range'), '"v1"');
      assert.equal(request.headers.get('Accept-Encoding'), 'identity');
    }
  }
});

test('withdrawing private storage access stops the next redirect before another range opens', async () => {
  const secret = 'signed-redirect-signing-key', source = 'https://storage.internal./media';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: source, signingSecret: secret, upstreamHeaders: { Authorization: 'Bearer sealed' } });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) {
    /** @type {Request[]} */
    const calls = [];
    /** @type {import('../src/proxy-handler.mjs').ProxyEnv} */
    const env = {
      PROXY_SIGNING_SECRET: secret, ALLOW_PRIVATE_UPSTREAM: true,
      async upstreamFetch(target, init) {
        calls.push(new Request(target, init));
        env.ALLOW_PRIVATE_UPSTREAM = false;
        return Response.redirect(source + '/final', 307);
      },
    };
    const read = () => handle(new Request(address, { method, headers: { Range: 'bytes=1-3' } }), env);
    const refused = await read();
    assert.equal(refused.status, 502);
    assert.equal(refused.headers.has('Location'), false);
    assert.equal((await read()).status, 403);
    assert.deepEqual(calls.map(request => request.url), [source]);
    assert.equal(calls[0].headers.get('Authorization'), 'Bearer sealed');
    assert.equal(calls[0].headers.get('Range'), 'bytes=1-3');
  }
});

test('a transport that follows a redirect itself cannot supply unverified media', async () => {
  const secret = 'signed-redirect-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  let releases = 0, aborted = 0;
  const result = await createProxyFetchHandler()(new Request(address), {
    PROXY_SIGNING_SECRET: secret,
    upstreamFetch: async (target, options) => {
      options?.signal?.addEventListener('abort', () => aborted++);
      const response = new Response(new ReadableStream({ cancel() { releases++; } }), { headers: { ETag: '"wrong"' } });
      return Object.defineProperty(response, 'redirected', { value: true });
    },
  });
  assert.equal(result.status, 502);
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(result.headers.has('ETag'), false);
  assert.equal(releases, 1);
  assert.equal(aborted, 1);
});

test('a redirect and a rejected range abort only their own origin requests', { timeout: 5000 }, async t => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  for (const result of ['shifted', 'changed', 'valid']) {
    /** @type {AbortSignal[]} */
    const origins = [];
    let releases = 0;
    const stalled = () => new ReadableStream({
      cancel() { releases++; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    const response = await handle(new Request(address, {
      headers: { Range: 'bytes=1-3', 'If-Range': '"v1"' }, signal: t.signal,
    }), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async (target, options) => {
        assert.ok(options?.signal);
        origins.push(options.signal);
        if (origins.length === 1)
          return new Response(stalled(), { status: 302, headers: { Location: '/final' } });
        assert.equal(String(target), 'https://media.example/final');
        assert.equal(origins[0].aborted, true);
        assert.equal(origins[1].aborted, false);
        return new Response(result === 'valid' ? 'abc' : stalled(), { status: 206, headers: {
          'Content-Range': result === 'shifted' ? 'bytes 2-4/5' : 'bytes 1-3/5',
          ETag: result === 'changed' ? '"v2"' : '"v1"',
        } });
      },
    });
    assert.equal(origins.length, 2);
    if (result === 'valid') {
      assert.equal(response.status, 206);
      assert.equal(await response.text(), 'abc');
      assert.equal(origins[1].aborted, false);
      assert.equal(releases, 1);
    } else {
      assert.equal(response.status, 502);
      assert.equal(origins[1].aborted, true);
      assert.equal(releases, 2);
    }
    assert.equal(t.signal.aborted, false);
  }
});

test('slow media stops only when the consumer is waiting, for raw and filtered responses', { timeout: 5000 }, async t => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const raw of [false, true]) {
    let releases = 0;
    /** @type {AbortSignal[]} */
    const origins = [];
    const response = await createProxyFetchHandler()(new Request(address + (raw ? '&strip=0' : '')), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async (_target, options) => {
        assert.ok(options?.signal);
        origins.push(options.signal);
        return new Response(new ReadableStream({ cancel() { releases++; return new Promise(() => {}); } }));
      },
    });
    assert.equal(response.status, 200);
    t.mock.timers.tick(120000);
    assert.equal(releases, 0);
    assert.equal(origins[0].aborted, false);
    const read = response.arrayBuffer();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(15000);
    await assert.rejects(read, { name: 'TimeoutError' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(releases, 1);
    assert.equal(origins[0].reason.name, 'TimeoutError');
  }
});

test('invalid Cluster data after a delivered prefix aborts fetch even if the decoder pauses', { timeout: 5000 }, async t => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const storage = new ReadableStream({
    pull(controller) {
      // The Cluster header and two timestamps arrive in a single origin chunk.
      controller.enqueue(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x86, 0xe7, 0x81, 0, 0xe7, 0x81, 1));
    },
    cancel() { return new Promise(() => {}); },
  }, { highWaterMark: 0 });
  /** @type {AbortSignal[]} */
  const origins = [];
  const response = await createProxyFetchHandler()(new Request(address + '&window=0-10', { signal: t.signal }), {
    PROXY_SIGNING_SECRET: secret,
    upstreamFetch: async (_target, options) => {
      assert.ok(options?.signal);
      origins.push(options.signal);
      return new Response(storage, { status: 206, headers: { 'Content-Range': 'bytes 0-10/20' } });
    },
  });
  assert.equal(response.status, 200);
  const reader = response.body?.getReader();
  assert.ok(reader && (await reader.read()).value?.length);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.locked, false);
  assert.match(origins[0].reason.message, /timestamp/);
  assert.equal(t.signal.aborted, false);
  await assert.rejects(reader.read(), /timestamp/);
});

test('a storage failure traverses paused range and track filters without another pull', { timeout: 5000 }, async t => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  const cluster = makeCluster(0, [makeSimpleBlock(1, 0, 512, 0x11), makeSimpleBlock(2, 0, 256, 0x22)]);
  for (const layout of ['raw', 'compact', 'sparse', 'whole']) {
    const url = new URL(address);
    const headers = new Headers();
    const last = cluster.length - 1;
    if (layout === 'raw') headers.set('Range', 'bytes=0-' + last);
    else if (layout !== 'whole') url.searchParams.set('window', '0-' + last);
    if (layout === 'sparse') url.searchParams.set('layout', 'sparse');
    let pulls = 0;
    /** @type {(reason: Error) => void} */
    let fail = () => assert.fail('Storage did not start');
    const storage = new ReadableStream({
      start(controller) { fail = error => controller.error(error); },
      pull(controller) { if (++pulls === 1) controller.enqueue(cluster.subarray(0, -4)); },
    }, { highWaterMark: 0 });
    /** @type {AbortSignal[]} */
    const origins = [];
    const response = await handle(new Request(url, { signal: t.signal, headers }), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async (_target, options) => {
        assert.ok(options?.signal);
        origins.push(options.signal);
        return new Response(storage, { status: layout === 'whole' ? 200 : 206, headers: {
          'Content-Length': String(cluster.length),
          ...(layout === 'whole' ? {} : { 'Content-Range': `bytes 0-${last}/${cluster.length}` }),
        } });
      },
    });
    assert.equal(response.status, layout === 'raw' ? 206 : 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    assert.ok((await reader.read()).value?.length, layout);
    const error = new Error('Storage reset during pause');
    const failed = assert.rejects(reader.closed, reason => reason === error);
    fail(error);
    await failed;
    assert.equal(pulls, 1, layout);
    assert.equal(storage.locked, false, layout);
    assert.equal(origins[0].reason, error, layout);
    assert.equal(t.signal.aborted, false);
    await assert.rejects(reader.read(), reason => reason === error);
  }
});

test('a paused request neither pulls ahead nor waits on a stuck storage cancellation', { timeout: 5000 }, async () => {
  for (const waiting of [false, true]) {
    const lifetime = new AbortController();
    let pulls = 0, releases = 0;
    const source = new ReadableStream({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(Uint8Array.of(17));
      },
      cancel() { releases++; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    const reader = mediaResponseBody(source, lifetime.signal).getReader();
    assert.equal(pulls, 0);
    assert.deepEqual((await reader.read()).value, Uint8Array.of(17));
    await Promise.resolve();
    assert.equal(pulls, 1);
    const pending = waiting && reader.read();
    lifetime.abort(new Error('seek'));
    await assert.rejects(pending || reader.read(), /seek/);
    assert.equal(source.locked, false);
    assert.equal(releases, 1);
  }
});

test('raw byte counts and Matroska filtering never pull storage ahead of the decoder', { timeout: 5000 }, async () => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  const cluster = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x8a, 0xe7, 0x81, 0,
    0xa3, 0x85, 0x81, 0, 0, 0x80, 0xaa);
  for (const layout of ['raw', 'compact', 'sparse', 'whole']) {
    const url = new URL(address);
    const headers = new Headers();
    if (layout === 'raw') headers.set('Range', 'bytes=0-14');
    else if (layout !== 'whole') url.searchParams.set('window', '0-14');
    if (layout === 'sparse') url.searchParams.set('layout', 'sparse');
    let pulls = 0, releases = 0;
    /** @type {AbortSignal[]} */
    const origins = [];
    const storage = new ReadableStream({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(cluster);
        else controller.close();
      },
      cancel() { releases++; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    const request = new Request(url, { headers });
    const response = await handle(request, {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async (_target, options) => {
        assert.ok(options?.signal);
        origins.push(options.signal);
        return new Response(storage, { status: layout === 'whole' ? 200 : 206, headers: {
          'Content-Length': '15', ...(layout === 'whole' ? {} : { 'Content-Range': 'bytes 0-14/15' }),
        } });
      },
    });
    assert.equal(response.status, layout === 'raw' ? 206 : 200);
    assert.ok(response.body);
    const reader = response.body.getReader();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pulls, 0, layout);
    const { value } = await reader.read();
    assert.ok(value?.byteLength);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pulls, 1, layout);
    const seek = new Error('seek');
    assert.equal(origins[0].aborted, false, layout);
    await reader.cancel(seek);
    assert.equal(origins[0].reason, seek, layout);
    assert.equal(request.signal.aborted, false);
    assert.equal(releases, 1, layout);
    assert.equal(storage.locked, false);
  }
});

test('abandoned raw and filtered responses release the upstream reader even when fetch ignores abort', { timeout: 5000 }, async () => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  for (const layout of ['raw', 'compact', 'sparse', 'whole']) {
    const lifetime = new AbortController();
    const url = new URL(address);
    const headers = new Headers();
    if (layout === 'raw') headers.set('Range', 'bytes=0-63');
    else if (layout !== 'whole') url.searchParams.set('window', '0-63');
    if (layout === 'sparse') url.searchParams.set('layout', 'sparse');
    let released = () => {};
    const cancelled = new Promise(resolve => { released = () => resolve(undefined); });
    let releases = 0;
    const response = await handle(new Request(url, { signal: lifetime.signal, headers }), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async () => new Response(new ReadableStream({
        cancel() { releases++; released(); },
      }), layout === 'whole' ? { status: 200 } : { status: 206, headers: { 'Content-Range': 'bytes 0-63/64' } }),
    });
    assert.equal(response.status, layout === 'raw' ? 206 : 200);
    const pending = response.arrayBuffer();
    lifetime.abort(new Error('new selection'));
    await assert.rejects(pending, /new selection/);
    await cancelled;
    assert.equal(releases, 1);
  }
});

test('a late redirect cannot start another read after disconnect and slow cleanup cannot stall an HTTP error', { timeout: 5000 }, async () => {
  const secret = 'range-abort-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  let arrived = () => {}, finish = () => {}, release = () => {};
  const started = new Promise(resolve => { arrived = () => resolve(undefined); });
  const delayed = new Promise(resolve => { finish = () => resolve(undefined); });
  const cancelled = new Promise(resolve => { release = () => resolve(undefined); });
  const lifetime = new AbortController();
  let requests = 0;
  const pending = handle(new Request(address, { signal: lifetime.signal }), {
    PROXY_SIGNING_SECRET: secret,
    upstreamFetch: async () => {
      requests++;
      arrived();
      await delayed;
      return new Response(new ReadableStream({ cancel() { release(); } }), { status: 302, headers: { Location: '/other' } });
    },
  });
  await started;
  lifetime.abort();
  assert.equal((await pending).status, 502);
  finish();
  await cancelled;
  assert.equal(requests, 1);
  for (const stuck of [true, false]) {
    let count = 0;
    const result = await handle(new Request(address), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async () => new Response(new ReadableStream({
        cancel() { count++; return stuck ? new Promise(() => {}) : Promise.reject(Error('storage close failed')); },
      }), { status: 403 }),
    });
    assert.equal(result.status, 403);
    assert.equal(await result.text(), '');
    assert.equal(count, 1);
  }
});

test('raw requests retain the final source clock beside Last-Modified', async t => {
  const secret = 'range-source-date-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  const modified = 'Sun, 06 Nov 1994 08:49:37 GMT', sent = 'Sun, 06 Nov 1994 08:49:38 GMT';
  for (const method of ['GET', 'HEAD']) for (const status of [200, 206, 416]) {
    const headers = new Headers();
    if (status !== 200) headers.set('Range', status === 206 ? 'bytes=1-' : 'bytes=3-');
    const result = await handle(new Request(address, { method, headers, signal: t.signal }), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async url => {
        if (String(url).endsWith('/video')) return new Response(null, { status: 302, headers: { Location: '/final', Date: modified } });
        const body = status === 206 ? 'bc' : 'abc';
        const reply = new Headers({ Date: sent, 'Last-Modified': modified, 'Content-Length': String(body.length) });
        if (status !== 200) reply.set('Content-Range', status === 206 ? 'bytes 1-2/3' : 'bytes */3');
        return new Response(method === 'HEAD' ? null : body, { status, headers: reply });
      },
    });
    assert.equal(result.status, status);
    assert.equal(result.headers.get('Date'), sent);
    assert.equal(result.headers.get('Last-Modified'), modified);
    assert.equal(await result.text(), method === 'HEAD' || status === 416 ? '' : status === 206 ? 'bc' : 'abc');
  }
});

test('only a validated open-ended resume can return a capped span before EOF', async t => {
  const secret = 'range-capped-resume-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  const tag = '"source-2"', date = 'Sun, 06 Nov 1994 08:49:37 GMT';
  for (const method of ['GET', 'HEAD']) for (const validator of [tag, date]) {
    let offset = 2, bytes = '';
    while (offset < 9) {
      const request = new Request(address, { method, signal: t.signal,
        headers: { Range: 'bytes=' + offset + '-', 'If-Range': validator } });
      const end = Math.min(8, offset + 2);
      const result = await handle(request, {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async (_url, init) => {
          const headers = new Headers(init?.headers);
          assert.equal(headers.get('Range'), 'bytes=' + offset + '-');
          assert.equal(headers.get('If-Range'), validator);
          return new Response(method === 'HEAD' ? null : 'abcdefghi'.slice(offset, end + 1), { status: 206,
            headers: { 'Content-Range': 'bytes ' + offset + '-' + end + '/9', ETag: tag, 'Last-Modified': date } });
        },
      });
      assert.equal(result.status, 206);
      assert.equal(result.headers.get('Content-Range'), 'bytes ' + offset + '-' + end + '/9');
      assert.equal(result.headers.get('Content-Length'), String(end + 1 - offset));
      bytes += await result.text();
      offset = end + 1;
    }
    assert.equal(bytes, method === 'HEAD' ? '' : 'cdefghi');
  }
  const headers = new Headers({ 'Content-Range': 'bytes 2-4/9', ETag: tag });
  for (const invalid of [null, '"other"', 'W/' + tag]) assert.equal(mediaRangeLength('bytes=2-', invalid, headers), undefined);
  for (const invalid of ['bytes=2-8', 'bytes=1-', 'bytes=-7']) assert.equal(mediaRangeLength(invalid, tag, headers), undefined);
  assert.equal(mediaRangeLength('bytes=2-', tag, headers, { exact: true }), undefined);
  headers.set('Content-Range', 'bytes 2-4/*');
  assert.equal(mediaRangeLength('bytes=2-', tag, headers), undefined);
});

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
  for (const tag of ['"v1,part2"', 'W/"v1,part2"']) {
    headers.set('ETag', tag);
    headers.set('Last-Modified', date);
    assert.equal(mediaRangeLength('bytes=2-4', date, headers), 3n);
    assert.equal(mediaRangeLength('bytes=2-4', tag, headers), tag.startsWith('W/') ? undefined : 3n);
    headers.append('ETag', tag);
    assert.equal(mediaRangeLength('bytes=2-4', date, headers), undefined);
    assert.equal(mediaRangeLength('bytes=2-4', null, headers), undefined);
  }
});

test('a range cannot complete until the origin has ended cleanly', async () => {
  for (const ending of ['close', 'extra', 'broken', 'cancel']) {
    const source = new TransformStream();
    const writer = source.writable.getWriter();
    const reader = exactMediaBody(source.readable, 4n).getReader();
    const next = reader.read();
    await writer.write(Uint8Array.of(1, 2, 3, 4));
    assert.deepEqual((await next).value, Uint8Array.of(1, 2, 3));
    const last = reader.read();
    await writer.write(new Uint8Array());
    if (ending === 'close') {
      await writer.close();
      assert.deepEqual((await last).value, Uint8Array.of(4));
      assert.equal((await reader.read()).done, true);
    } else if (ending === 'cancel') {
      const failure = assert.rejects(writer.closed, /seek/);
      await reader.cancel(new Error('seek'));
      assert.equal((await last).done, true);
      await failure;
    } else {
      const failure = assert.rejects(last, /Oversized media range|origin error/);
      if (ending === 'extra') await writer.write(Uint8Array.of(5));
      else await writer.abort(new Error('origin error'));
      await failure;
    }
  }
  const one = exactMediaBody(new Blob([Uint8Array.of(0)]).stream(), 1n);
  assert.deepEqual(new Uint8Array(await new Response(one).arrayBuffer()), Uint8Array.of(0));
});

test('raw and transformed responses publish the same exact byte count across padded and chunked origins', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  const cluster = makeCluster(0, [makeSimpleBlock(1, 0, 100, 0x11), makeSimpleBlock(2, 0, 234, 0x22)]);
  const bounds = '0-' + (cluster.length - 1);
  for (const method of ['GET', 'HEAD']) for (const mode of ['file', 'range', 'sequential', 'compact', 'sparse']) {
    const indexed = mode === 'compact' || mode === 'sparse';
    const partial = indexed || mode === 'range';
    const strip = indexed || mode === 'sequential';
    const query = indexed ? '&window=' + bounds + (mode === 'sparse' ? '&layout=sparse' : '') : mode === 'file' ? '&strip=0' : '';
    const request = new Request(address + query, { method, headers: mode === 'range' ? { Range: 'bytes=' + bounds } : {} });
    for (const length of ['000' + cluster.length, undefined, '0' + (cluster.length + 1), '1, 1', '1e3']) {
      const result = await handle(request, {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(method === 'HEAD' ? null : cluster.slice(), {
          status: partial ? 206 : 200,
          headers: { ...(partial && { 'Content-Range': 'bytes ' + bounds + '/' + cluster.length }),
            ...(length && { 'Content-Length': length }) },
        }),
      });
      if (length === '1, 1' || length === '1e3' || partial && length && Number(length) !== cluster.length) {
        assert.equal(result.status, 502);
        continue;
      }
      assert.equal(result.status, mode === 'range' ? 206 : 200);
      const expected = partial ? String(cluster.length) : length ? String(BigInt(length)) : null;
      assert.equal(result.headers.get('X-Stream-Raw-Bytes'), strip ? expected : null);
      assert.equal(result.headers.get('Content-Length'), strip ? null : expected);
      if (method === 'HEAD') assert.equal(result.body, null);
      else if (!partial && length && Number(length) !== cluster.length) await assert.rejects(result.arrayBuffer(), /Incomplete media range/);
      else {
        const bytes = strip ? relay.stripMatroskaClusterBuffer(cluster, [1], indexed ? { preserveOffsets: mode === 'sparse' } : undefined).output : cluster;
        assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
      }
    }
  }
  for (const length of ['0000', '0009007199254740993']) {
    const response = await handle(new Request(address + '&strip=0', { method: BigInt(length) ? 'HEAD' : 'GET' }), {
      PROXY_SIGNING_SECRET: secret, upstreamFetch: async () => new Response(null, { headers: { 'Content-Length': length } }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Length'), BigInt(length).toString());
  }
});

test('a complete Cluster cannot disguise a truncated or oversized full-file strip', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  const cluster = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x8a, 0xe7, 0x81, 0,
    0xa3, 0x85, 0x81, 0, 0, 0x80, 0xaa);
  for (const count of [1, 2, 3]) {
    const result = await handle(new Request(address), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(cluster); controller.enqueue(cluster); controller.close(); },
      }), { headers: { 'Content-Length': String(count * cluster.length), 'X-Stream-Stripped-Bytes': '0' } }),
    });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('X-Stream-Raw-Bytes'), String(count * cluster.length));
    if (count === 2) {
      const output = [...cluster.slice(0, 4), 1, ...Array(7).fill(0xff), ...cluster.slice(5)];
      assert.deepEqual(new Uint8Array(await result.arrayBuffer()), Uint8Array.from([...output, ...output]));
    } else await assert.rejects(result.arrayBuffer(), count === 3 ? /Incomplete media range/ : /Oversized media range/);
  }
});

test('raw reads normalize a decimal zero and expose representation metadata across origins', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) for (const count of ['0', '000', '', '+0', '0, 0', '0e0', '01']) {
    const request = new Request(address, { method, headers: { Origin: 'https://player.example', Range: 'bytes=0-3' } });
    const result = await handle(request, {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async () => new Response(method === 'GET' ? 'data' : null, { status: 206, headers: {
        'X-Stream-Stripped-Bytes': count, 'Content-Range': 'bytes 0-3/7', 'Last-Modified': 'Sun, 06 Nov 1994 08:49:37 GMT',
      } }),
    });
    if (count === '0' || count === '000') {
      assert.equal(result.status, 206);
      assert.equal(result.headers.get('X-Stream-Stripped-Bytes'), '0');
      assert.equal(result.headers.get('Last-Modified'), 'Sun, 06 Nov 1994 08:49:37 GMT');
      const exposed = result.headers.get('Access-Control-Expose-Headers')?.split(', ');
      for (const name of ['Content-Encoding', 'Last-Modified', 'ETag', 'Date', 'X-Stream-Stripped-Bytes'])
        assert.ok(exposed?.includes(name));
      assert.equal(await result.text(), method === 'GET' ? 'data' : '');
    } else {
      assert.equal(result.status, 502);
      assert.equal(result.body, null);
    }
  }
});

test('even a HEAD window needs room for a Cluster and its Timestamp before opening storage', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  const minimum = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x82, 0xe7, 0x80);
  for (const method of ['GET', 'HEAD']) for (const preserveOffsets of [false, true]) {
    for (const size of [5, 6, 7]) {
      let opened = 0;
      const url = address + '&window=70-' + (69 + size) + (preserveOffsets ? '&layout=sparse' : '');
      const result = await handle(new Request(url, { method }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => {
          opened++;
          return new Response(method === 'HEAD' ? null : minimum, { status: 206, headers: { 'Content-Range': 'bytes 70-76/100' } });
        },
      });
      const options = { keepTracks: [1], windowLength: size, preserveOffsets };
      if (size < 7) {
        assert.equal(result.status, 400);
        assert.equal(opened, 0);
        assert.throws(() => relay.createMatroskaStripStream(options), /Cluster length/);
        assert.throws(() => relay.MatroskaClusterStripper.verifyWindow(options), /Cluster length/);
        continue;
      }
      assert.equal(opened, 1);
      assert.equal(result.status, 200);
      assert.equal(result.headers.get('X-Stream-Raw-Bytes'), '7');
      if (method === 'HEAD') assert.equal(result.body, null);
      else {
        const body = new Uint8Array(await result.arrayBuffer());
        assert.deepEqual(body.slice(12), minimum.slice(5));
        const verifier = relay.MatroskaClusterStripper.verifyWindow(options);
        verifier.push(body);
        verifier.finish();
      }
    }
  }
});

test('raw reads and filtering reject transformed media and ambiguous origin versions before streaming', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) for (const mode of ['file', 'range', 'window']) {
    const size = mode === 'window' ? 7 : 5;
    const request = new Request(address + (mode === 'window' ? '&window=0-6' : ''), {
      method, headers: mode === 'range' ? { Range: 'bytes=0-4' } : {},
    });
    for (const [name, value] of [['X-Stream-Source-ETag', '"old"'], ['X-Stream-Raw-Bytes', '5'],
      ['X-Stream-Stripped-Tracks', '3'], ['X-Stream-Stripped-Bytes', '1'], ['X-Stream-Window-Layout', 'sparse'],
      ['X-Stream-Keep-Tracks', '1'], ['X-Stream-Retained-Bytes', '5'], ['ETag', '"v1", "v2"'],
      ['ETag', 'W/"v1", W/"v1"'], ['Last-Modified', 'Sun, 06 Nov 1994 08:49:37 GMT, Sun, 06 Nov 1994 08:49:38 GMT']]) {
      let cancelled = false;
      const result = await handle(request, {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
          status: mode === 'file' ? 200 : 206, headers: { [name]: value, 'Content-Length': String(size),
            ...(mode === 'file' ? {} : { 'Content-Range': 'bytes 0-' + (size - 1) + '/' + size }) },
        }),
      });
      assert.equal(result.status, 502);
      assert.equal(cancelled, true);
      assert.equal(result.headers.has(name), false);
    }
  }
});

test('a successful storage operation must actually supply a media representation', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  for (const status of [200, 202, 204, 205]) {
    const result = await handle(new Request(address), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async () => new Response(null, { status, headers: { 'Content-Length': '8' } }),
    });
    assert.equal(result.status, 502);
  }
});

test('successful storage error documents cannot replace a movie or a byte range', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  for (const type of ['TEXT/HTML; charset=utf-8', 'text/xml', 'application/xhtml+xml', 'application/json',
    'application/vnd.api+json; charset=UTF-8', 'text/json', 'video/mp4, Application/Storage.Error+JSON',
    'application/xml', 'application/problem+json', 'video/mp4, application/problem+xml; charset=utf-8',
    'video/mp4; note="source, preview", application/problem+json', 'text/html; note="source, video/mp4"']) {
    assert.equal(relay.isMediaErrorDocument(type), true);
    for (const method of ['GET', 'HEAD']) for (const status of [200, 206]) {
      let discarded = false;
      const body = method === 'HEAD' ? null : new ReadableStream({
        pull() { assert.fail('Read the storage error page'); }, cancel() { discarded = true; },
      }, { highWaterMark: 0 });
      const response = await handle(new Request(address, { method, headers: status === 206 ? { Range: 'bytes=8-11' } : {} }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(body, { status, headers: { 'Content-Type': type,
          'Content-Length': '4', ETag: '"private"', ...(status === 206 && { 'Content-Range': 'bytes 8-11/16' }) } }),
      });
      assert.equal(response.status, 502);
      assert.equal(response.headers.has('ETag'), false);
      assert.equal(response.headers.has('Content-Range'), false);
      assert.equal(await response.text(), '');
      assert.equal(discarded, method === 'GET');
    }
  }
  for (const type of [null, 'application/octet-stream', 'application/dash+xml', 'video/mp4', 'audio/aac', 'application/json-seq']) {
    assert.equal(relay.isMediaErrorDocument(type), false);
  }
});

test('raw reads distinguish joined Content-Type values from quoted codec parameters', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  for (const [type, valid] of /** @type {const} */ ([
    ['video/mp4, video/mp4', false], ['video/mp4; charset=utf-8, audio/aac', false],
    ['video/mp4; codecs="avc1,mp4a", application/octet-stream', false], ['video/mp4; codecs="avc1,mp4a', false],
    ['video/mp4; codecs="avc1,mp4a"; note="a\\",b"', true], ['video/mp4; profile=main', true],
    ['video/mp4; note="original, text/html; preview"', true],
    ['video/mp4; formats="video/mp4, application/problem+json, text/xml"; quality=high', true],
  ])) {
    assert.equal(relay.isAmbiguousMediaType(type), !valid);
    for (const status of [200, 206]) for (const method of ['GET', 'HEAD']) {
      const headers = new Headers({ 'Content-Type': type, 'Content-Length': '4', ETag: '"v1"' });
      if (status === 206) {
        headers.set('Content-Range', 'bytes 0-3/8');
        assert.equal(relay.mediaRangeLength('bytes=0-3', null, headers), valid ? 4n : undefined);
      }
      const response = await handle(new Request(address, { method, headers: status === 206 ? { Range: 'bytes=0-3' } : {} }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(method === 'HEAD' ? null : Uint8Array.of(1, 2, 3, 4), { status, headers }),
      });
      assert.equal(response.status, valid ? status : 502, type);
      assert.equal(response.headers.get('Content-Type'), valid ? type : null);
      assert.equal(response.headers.has('ETag'), valid);
      assert.equal((await response.arrayBuffer()).byteLength, valid && method === 'GET' ? 4 : 0);
    }
  }
});

test('a multipart body cannot supply a single range or an entire media file', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) {
    for (const status of [200, 206]) {
      const response = await handle(new Request(address, { method, headers: { Range: 'bytes=8-11' } }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(method === 'HEAD' ? null : Uint8Array.of(1, 2, 3, 4), {
          status, headers: { 'Content-Type': 'Multipart/ByteRanges; boundary=part',
            ...(status === 206 && { 'Content-Range': 'bytes 8-11/16' }) },
        }),
      });
      assert.equal(response.status, 502);
      assert.equal(response.headers.has('Content-Range'), false);
    }
  }
});

test('only an unambiguous multi-range response can carry a MIME envelope', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) {
    for (const type of ['multipart/mixed; boundary=a', 'video/mp4, multipart/related; boundary=a',
      'multipart/byteranges', 'multipart/byteranges; boundary=a; boundary=b', 'multipart/byteranges; boundary=""',
      'multipart/byteranges; boundary="ab "', 'multipart/byteranges; boundary=a, video/mp4',
      'multipart/byteranges; boundary=' + 'x'.repeat(71), 'video/mp4']) {
      for (const status of [200, 206]) {
        let cancelled = 0;
        const headers = new Headers({ 'Content-Type': type, ETag: '"origin"' });
        if (type === 'video/mp4') headers.set('Content-Range', '');
        const response = await handle(new Request(address, { method,
          headers: status === 206 ? { Range: 'bytes=0-1,4-5' } : {} }), {
          PROXY_SIGNING_SECRET: secret,
          upstreamFetch: async () => new Response(new ReadableStream({ cancel() { cancelled++; } }), { status, headers }),
        });
        assert.equal(response.status, 502, type);
        assert.equal(response.headers.has('ETag'), false);
        assert.notEqual(response.headers.get('Content-Type'), type);
        assert.equal(cancelled, 1);
      }
    }
    const body = '--a,b\r\nContent-Range: bytes 0-1/8\r\n\r\nab\r\n--a,b\r\nContent-Range: bytes 4-5/8\r\n\r\nef\r\n--a,b--\r\n';
    const type = 'Multipart/ByteRanges; charset=us-ascii; boundary="a,b"';
    for (const range of ['bytes=0-1, 4-5', 'bytes=0-1,', 'bytes=0-1,5-4', 'items=0-1,4-5', 'bytes=0-1,-0']) {
      const response = await handle(new Request(address, { method, headers: { Range: range } }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response(body, {
          status: 206, headers: { 'Content-Type': type, 'Content-Length': String(body.length) },
        }),
      });
      if (range !== 'bytes=0-1, 4-5') { assert.equal(response.status, 502, range); continue; }
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('Content-Type'), type);
      assert.equal(response.headers.get('Content-Length'), String(body.length));
      assert.equal(await response.text(), method === 'HEAD' ? '' : body);
    }
  }
});

test('a single response to multiple byte ranges must cover exactly their satisfiable union', async () => {
  const secret = 'range-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  for (const method of ['GET', 'HEAD']) {
    /** @param {string} range @param {string} contentRange */
    const read = (range, contentRange, tag = '"current"', length = '4') => handle(new Request(address, {
      method, headers: { Range: range, 'If-Range': '"current"' },
    }), {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async (url, init) => {
        assert.equal(new Headers(init?.headers).get('Range'), range);
        const status = contentRange.includes('*/') ? 416 : 206;
        const payload = status === 416 ? 'private diagnostics' : 'abcd';
        return new Response(method === 'HEAD' ? null : payload, { status, headers: {
          'Content-Range': contentRange, ETag: tag, 'Content-Length': length,
        } });
      },
    });
    for (const [range, extent] of [
      ['bytes=6-7, 4-5', 'bytes 4-7/8'],
      ['bytes=6-,4-6,5-5,10-', 'bytes 4-7/8'],
      ['bytes=-2, 4-5', 'bytes 4-7/8'],
      ['bytes=4-80,10-', 'bytes 4-7/8'],
      ['bytes=9-10,-9', 'bytes 0-3/4'],
      ['bytes=9007199254740993-9007199254740994,-2', 'bytes 9007199254740993-9007199254740996/9007199254740997'],
    ]) {
      const result = await read(range, extent);
      assert.equal(result.status, 206, range);
      assert.equal(result.headers.get('Content-Range'), extent);
      assert.equal(result.headers.get('X-Stream-Stripped-Bytes'), '0');
      assert.equal(await result.text(), method === 'HEAD' ? '' : 'abcd');
    }
    for (const range of ['bytes=4-5,7-', 'bytes=3-5,6-7', 'bytes=4-7,6-5', 'bytes=4-7,', 'bytes=4-7,-0',
      'bytes=6-7,6-7', 'bytes=8-9,11-', 'bytes=-5,6-7']) {
      assert.equal((await read(range, 'bytes 4-7/8')).status, 502, range);
    }
    for (const result of [await read('bytes=4-5,6-7', 'bytes 4-7/*'), await read('bytes=4-5,6-7', 'bytes 4-7/8', '"old"'),
      await read('bytes=4-5,6-7', 'bytes 4-7/8', '"current"', '5'), await read('bytes=7-9,8-', 'bytes */8'),
      await read('bytes=8-9,-1', 'bytes */8'), await read('bytes=8-9,10-', 'bytes */8', '"old"')]) {
      assert.equal(result.status, 502);
      assert.equal(result.headers.has('Content-Range'), false);
    }
    for (const [range, extent] of [['bytes=8-9,10-', 'bytes */8'], ['bytes=-1,2-3', 'bytes */0']]) {
      const result = await read(range, extent);
      assert.equal(result.status, 416);
      assert.equal(result.headers.get('Content-Range'), extent);
      assert.equal(result.headers.get('ETag'), '"current"');
      assert.equal(await result.text(), '');
    }
  }
});

test('public end-of-media checks preserve the full file length and reject a reversed or missing range', () => {
  const headers = new Headers({ 'Content-Range': 'bytes */9007199254740993' });
  assert.equal(confirmsEndOfMedia('bytes=9007199254740993-', headers), true);
  for (const range of [undefined, 'bytes=9007199254740992-', 'bytes=9007199254740993-1', 'bytes=-1', 'bytes=0-1,2-3']) {
    assert.equal(confirmsEndOfMedia(range, headers), false);
  }
  headers.set('Content-Range', 'bytes */000');
  for (const range of ['bytes=-1', 'bytes=-9007199254740993', 'bytes=0-']) {
    assert.equal(confirmsEndOfMedia(range, headers), true);
  }
  for (const range of ['bytes=-', 'bytes=3-2', 'bytes=-1,2-3']) {
    assert.equal(confirmsEndOfMedia(range, headers), false);
  }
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
    for (const size of [0, 1]) {
      const result = await handle(new Request(address, { method, headers: { Range: 'bytes=-8192', 'If-Range': '"current"' } }), {
        PROXY_SIGNING_SECRET: secret,
        upstreamFetch: async () => new Response('private diagnostics', { status: 416,
          headers: { 'Content-Range': 'bytes */' + size, ETag: '"current"', 'Content-Type': 'text/html' } }),
      });
      assert.equal(result.status, size === 0 ? 416 : 502);
      assert.equal(result.headers.get('Content-Range'), size === 0 ? 'bytes */0' : null);
      assert.equal(result.headers.has('Content-Type'), false);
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
