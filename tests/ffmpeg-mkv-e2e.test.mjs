// @ts-check

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Miniflare } from 'miniflare';
import { buildSignedProxyUrl, concatUint8Arrays } from '../src/index.mjs';
import { workerManifestModules } from './worker-modules.mjs';
import { createNodeProxyServer } from '../src/node-server.mjs';

const execFileAsync = promisify(execFile);

/**
 * Locate the complete Cluster elements in the generated Matroska fixture.
 * @param {Uint8Array} bytes
 */
function findClusterWindows(bytes) {
  const windows = [];
  // The muxer records a known Cluster length. Leave metadata between Clusters in the raw representation.
  for (let start = 0; start <= bytes.byteLength - 5; start++) {
    if (bytes[start] !== 0x1f || bytes[start + 1] !== 0x43 || bytes[start + 2] !== 0xb6 || bytes[start + 3] !== 0x75) continue;
    const first = bytes[start + 4];
    let mask = 128, width = 1;
    while (mask && (first & mask) === 0) { mask >>= 1; width++; }
    assert.ok(mask && width <= 5 && start + 4 + width <= bytes.byteLength, 'Expected a finite FFmpeg Cluster size');
    let length = first & (mask - 1);
    for (let index = 1; index < width; index++) length = length * 256 + bytes[start + 4 + index];
    const end = start + 4 + width + length;
    assert.ok(end <= bytes.byteLength, 'The fixture Cluster must fit in the file');
    windows.push({ start, end, width });
    start = end - 1;
  }
  return windows;
}

test('real FFmpeg multi-track Matroska stripped over HTTP decodes losslessly via ffprobe and ffmpeg CRC verification', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'mm-proxy-mkv-'));
  const sourceMkv = join(workDir, 'multi-track.mkv');
  const subsSrt = join(workDir, 'subs.srt');
  const attachment = join(workDir, 'subset.ttf');
  const strippedMkv = join(workDir, 'stripped.mkv');
  const switchedMkv = join(workDir, 'stitched-switched.mkv');

  try {
    // Font payloads are opaque to the proxy. Include block-like bytes to make
    // accidental parsing or filtering inside FileData observable.
    const font = Buffer.concat([Buffer.from('subset-fixture'), Buffer.alloc(65536, 0xa3), Buffer.from([0xa0, 0x84, 0x83, 0, 0, 0])]);
    await writeFile(attachment, font);
    await writeFile(
      subsSrt,
      '1\n00:00:00,200 --> 00:00:01,800\nFirst subtitle cue\n\n2\n00:00:02,000 --> 00:00:03,500\nSecond subtitle cue\n',
      'utf8',
    );

    // Generate a real 4-second Matroska with:
    // Track 1: H.264 video (1s GOP -> multiple Clusters & Cues)
    // Track 2: 480 Hz FLAC primary audio (retained)
    // Track 3: 960 Hz uncompressed 6-channel PCM 48kHz audio (heavy track to strip!)
    // Track 4: SubRip subtitle track (BlockGroup with BlockDuration, retained)
    await execFileAsync('ffmpeg', [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=24:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000:duration=4',
      '-i', subsSrt,
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:s:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '24', '-preset', 'ultrafast',
      '-c:a:0', 'flac',
      '-c:a:1', 'pcm_s24le', '-ac:a:1', '6',
      '-c:s:0', 'srt',
      '-attach', attachment, '-metadata:s:t:0', 'mimetype=font/ttf',
      sourceMkv,
    ]);

    const sourceBytes = new Uint8Array(await readFile(sourceMkv));
    const probe = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=format_name:stream=index,codec_name,codec_type', '-of', 'json', sourceMkv,
    ]);
    /** @type {{format: {format_name: string}, streams: {index: number, codec_name: string, codec_type: string}[]}} */
    const info = JSON.parse(probe.stdout);
    assert.ok(info.format.format_name.split(',').includes('matroska'));
    const mediaStreams = info.streams.map(({ index, codec_name, codec_type }) => ({
      Type: codec_type[0].toUpperCase() + codec_type.slice(1), Index: index, Codec: codec_name,
    }));
    const audioStreamIndices = mediaStreams.filter(stream => stream.Type === 'Audio').map(stream => stream.Index);
    assert.deepEqual(audioStreamIndices, [1, 2]);
    const fontOffset = Buffer.from(sourceBytes).indexOf(font);
    assert.ok(fontOffset > 0);
    assert.ok(sourceBytes.byteLength > 200_000, 'Expected bulky multi-track Matroska fixture');

    const originServer = createServer((req, res) => {
      if (req.url?.startsWith('/api/')) {
        if (req.headers['x-emby-token'] !== 'viewer-session') { res.writeHead(401).end(); return; }
        if (req.url === '/api/Users/Me') {
          res.end(JSON.stringify({ Id: 'viewer', Policy: { EnableMediaPlayback: true } })); return;
        }
        if (req.url.startsWith('/api/Items/movie/PlaybackInfo?')) {
          res.end(JSON.stringify({ MediaSources: [{ Id: 'edition', Container: info.format.format_name, SupportsDirectPlay: true,
            MediaStreams: mediaStreams }] })); return;
        }
        if (!req.url.startsWith('/api/Videos/movie/stream?')) { res.writeHead(404).end(); return; }
        if (req.headers['user-agent'] !== 'Jellyfin for Android/2.7.3 (Linux;Android 13) AndroidXMedia3/1.8.0') {
          res.writeHead(403).end(); return;
        }
      }
      const range = req.headers.range;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'video/x-matroska');
      res.setHeader('ETag', '"origin-mkv"');
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), sourceBytes.byteLength - 1) : sourceBytes.byteLength - 1;
          const slice = sourceBytes.subarray(start, end + 1);
          res.statusCode = 206;
          res.setHeader('Content-Range', `bytes ${start}-${end}/${sourceBytes.byteLength}`);
          // A storage origin can use a fixed-width decimal field. Window
          // readers expect the canonical byte count even across routes.
          res.setHeader('Content-Length', String(slice.byteLength).padStart(req.url?.startsWith('/api/') ? 10 : 1, '0'));
          res.end(req.method === 'HEAD' ? undefined : slice);
          return;
        }
      }
      res.statusCode = 200;
      res.setHeader('Content-Length', String(sourceBytes.byteLength));
      res.end(req.method === 'HEAD' ? undefined : sourceBytes);
    });
    await new Promise(resolve => originServer.listen(0, '127.0.0.1', () => resolve(undefined)));

    const secret = 'e2e-matroska-proxy-secret-key-2026!!';
    const proxyServer = createNodeProxyServer({
      env: {
        PROXY_SIGNING_SECRET: secret,
        ALLOW_PRIVATE_UPSTREAM: 'true',
      },
    });
    await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve(undefined)));

    /** @type {Miniflare | undefined} */
    let edge;
    try {
      const originAddr = originServer.address();
      const proxyAddr = proxyServer.address();
      assert.ok(originAddr && typeof originAddr === 'object');
      assert.ok(proxyAddr && typeof proxyAddr === 'object');

      const upstreamUrl = `http://127.0.0.1:${originAddr.port}/movie.mkv`;
      const proxyBaseUrl = `http://127.0.0.1:${proxyAddr.port}`;
      const source = new URL('/api/', upstreamUrl).href;
      const playerOrigin = 'https://player.example';

      // Keep Track 1 (video), Track 2 (480Hz FLAC), Track 4 (SRT subtitles); strip Track 3 (6ch PCM 24-bit)!
      const signedUrl = await buildSignedProxyUrl({
        proxyBaseUrl,
        upstreamUrl,
        signingSecret: secret,
        keepTracks: [1, 2, 4],
        mode: 'redirect-proxy',
      });

      const res = await fetch(signedUrl);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('X-Stream-Strip-Mode'), 'redirect-proxy');
      assert.equal(res.headers.get('X-Stream-Raw-Bytes'), String(sourceBytes.byteLength));

      const strippedBytes = new Uint8Array(await res.arrayBuffer());
      assert.ok(Buffer.from(strippedBytes).includes(font), 'Full stream must preserve the attachment verbatim');
      const savedRatio = 1 - strippedBytes.byteLength / sourceBytes.byteLength;
      assert.ok(
        savedRatio > 0.5,
        `Expected >50% bandwidth savings from stripping 6ch PCM track, got ${(savedRatio * 100).toFixed(1)}%`,
      );

      edge = new Miniflare({ cf: false, workers: [{ config: {
        name: 'mediamanager-proxy', compatibilityDate: '2026-10-01',
        manifest: { mainModule: 'worker.mjs', modules: await workerManifestModules() },
        env: { PROXY_SIGNING_SECRET: { type: 'text', value: secret }, ALLOW_PRIVATE_UPSTREAM: { type: 'text', value: 'true' },
          ALLOWED_ORIGINS: { type: 'text', value: playerOrigin }, CLIENT_PROXY_PUBLIC_URL: { type: 'text', value: proxyBaseUrl },
          CLIENT_PROXY_PROFILES: { type: 'text', value: JSON.stringify([{ source, userId: 'viewer', revision: 'approval' }]) } },
      } }] });
      const edgeResponse = await edge.dispatchFetch(signedUrl);
      assert.equal(edgeResponse.status, 200);
      assert.deepEqual(new Uint8Array(await edgeResponse.arrayBuffer()), strippedBytes);
      const edgeHead = await edge.dispatchFetch(signedUrl, { method: 'HEAD' });
      assert.equal(edgeHead.status, edgeResponse.status);
      assert.equal(edgeHead.headers.get('X-Stream-Raw-Bytes'), String(sourceBytes.byteLength));
      assert.equal(edgeHead.headers.get('ETag'), null);
      assert.notEqual(edgeHead.headers.get('Content-Length'), String(sourceBytes.byteLength));
      assert.equal((await edgeHead.arrayBuffer()).byteLength, 0);
      const edgeRange = await edge.dispatchFetch(signedUrl, { headers: { Range: 'bytes=0-63' } });
      assert.equal(edgeRange.status, 206);
      assert.equal(edgeRange.headers.get('Content-Length'), '64');
      assert.equal(edgeRange.headers.get('Content-Range'), `bytes 0-63/${sourceBytes.byteLength}`);
      assert.deepEqual(new Uint8Array(await edgeRange.arrayBuffer()), sourceBytes.subarray(0, 64));
      const edgeRangeHead = await edge.dispatchFetch(signedUrl, { method: 'HEAD', headers: { Range: 'bytes=0-63' } });
      assert.equal(edgeRangeHead.status, 206);
      assert.equal(edgeRangeHead.headers.get('Content-Length'), '64');
      assert.equal(edgeRangeHead.headers.get('Content-Range'), edgeRange.headers.get('Content-Range'));
      assert.equal((await edgeRangeHead.arrayBuffer()).byteLength, 0);

      await writeFile(strippedMkv, strippedBytes);

      // Decode retained video & audio streams with strict FFmpeg error + CRC checking
      await execFileAsync('ffmpeg', [
        '-v', 'error',
        '-err_detect', 'crccheck+bitstream+buffer',
        '-i', strippedMkv,
        '-map', '0:v:0', '-map', '0:a:0',
        '-f', 'null', '-',
      ]);

      // Decode retained subtitle stream back to SubRip text and verify exact cue preservation
      const { stdout: extractedSrt } = await execFileAsync('ffmpeg', [
        '-v', 'error',
        '-err_detect', 'crccheck+bitstream+buffer',
        '-i', strippedMkv,
        '-map', '0:s:0',
        '-f', 'srt', '-',
      ]);
      assert.ok(extractedSrt.includes('First subtitle cue'));
      assert.ok(extractedSrt.includes('Second subtitle cue'));

      // Verify packet counts per stream via ffprobe: Track 3 (stream index 2, a:1) must have ZERO packets!
      const { stdout } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-count_packets',
        '-show_entries', 'stream=index,codec_name,nb_read_packets',
        '-of', 'json',
        strippedMkv,
      ]);
      const parsed = JSON.parse(stdout);
      assert.equal(Number(parsed.streams[0].nb_read_packets), 96, 'All 96 video frames (4s @ 24fps) must be intact');
      assert.ok(Number(parsed.streams[1].nb_read_packets) > 0, 'Retained FLAC audio packets must be intact');
      assert.equal(
        Number(parsed.streams[2].nb_read_packets ?? 0),
        0,
        'Stripped 6-channel PCM track must contain 0 packets in the output stream',
      );
      assert.equal(Number(parsed.streams[3].nb_read_packets), 2, 'Both BlockGroup subtitle cues must be intact');

      // Verify stitched Cues-aligned Cluster windows with dynamic audio-track switching mid-playback!
      const windows = findClusterWindows(sourceBytes);
      assert.ok(windows.length >= 2, 'Expected multiple Clusters in fixture');
      const issued = await edge.dispatchFetch(source + 'mediamanager-proxy/tickets', {
        method: 'POST', headers: { Origin: playerOrigin, 'Content-Type': 'application/json', 'X-Emby-Token': 'viewer-session' },
        body: JSON.stringify({ itemId: 'movie', mediaSourceId: 'edition', userId: 'viewer', audioStreamIndex: 1, audioStreamIndices,
          playSessionId: 'playing', deviceId: 'test-device', directPlayProfile: { Container: 'mkv,matroska,webm', VideoCodec: 'h264', AudioCodec: 'flac,pcm_s24le' } }),
      });
      assert.equal(issued.status, 200);
      const approval = /** @type {{endpoint: string, audioStreamIndices: number[]}} */ (await issued.json());
      assert.deepEqual(approval.audioStreamIndices, audioStreamIndices);
      const { endpoint } = approval;
      const last = fontOffset + font.length - 1;
      const fontRead = { headers: { Origin: playerOrigin, Range: `bytes=${fontOffset}-${last}`, 'If-Range': '"origin-mkv"' } };
      for (const response of [await fetch(signedUrl, fontRead), await edge.dispatchFetch(endpoint, fontRead)]) {
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('Content-Range'), `bytes ${fontOffset}-${last}/${sourceBytes.length}`);
        assert.equal(response.headers.get('X-Stream-Stripped-Bytes'), '0');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), font);
      }
      /** @param {number} start @param {number} end */
      async function fetchRaw(start, end) {
        const reply = await fetch(signedUrl, { headers: { Range: `bytes=${start}-${end - 1}` } });
        assert.equal(reply.status, 206);
        return new Uint8Array(await reply.arrayBuffer());
      }
      const parts = [];
      let next = 0;
      for (const [index, { start, end, width }] of windows.entries()) {
        if (next < start) parts.push(await fetchRaw(next, start));
        const window = new URL(signedUrl);
        window.searchParams.set('window', `${start}-${end - 1}`);
        const request = index ? { headers: { 'X-Stream-Strip-Tracks': '1,3,4' } } : undefined;
        const reply = await fetch(window, request);
        assert.equal(reply.status, 200);
        assert.equal(reply.headers.get('X-Stream-Window-Range'), `bytes ${start}-${end - 1}/${sourceBytes.byteLength}`);
        const part = new Uint8Array(await reply.arrayBuffer());
        assert.deepEqual([...part.subarray(0, 12)], [0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        const delegated = new URL(endpoint);
        delegated.searchParams.set('window', `${start}-${end - 1}`);
        delegated.searchParams.set('keepTracks', index ? '1,3,4' : '1,2,4');
        /** @type {Awaited<ReturnType<Miniflare['dispatchFetch']>>} */
        const edgeWindow = await edge.dispatchFetch(delegated.href, { headers: { Origin: playerOrigin } });
        assert.equal(edgeWindow.status, 200);
        assert.equal(edgeWindow.headers.get('X-Stream-Strip-Mode'), 'client-proxy');
        assert.equal(edgeWindow.headers.get('X-Stream-Raw-Bytes'), String(end - start));
        assert.deepEqual(new Uint8Array(await edgeWindow.arrayBuffer()), part);
        window.searchParams.set('layout', 'sparse');
        delegated.searchParams.set('layout', 'sparse');
        const sparse = await fetch(window, request);
        /** @type {Awaited<ReturnType<Miniflare['dispatchFetch']>>} */
        const workerSparse = await edge.dispatchFetch(delegated.href, { headers: { Origin: playerOrigin } });
        for (const response of [sparse, workerSparse]) {
          assert.equal(response.status, 200);
          assert.equal(response.headers.get('X-Stream-Raw-Bytes'), String(end - start));
          assert.equal(response.headers.get('X-Stream-Window-Layout'), 'sparse');
          assert.match(response.headers.get('Access-Control-Expose-Headers') ?? '', /X-Stream-Window-Layout/i);
        }
        const reference = new Uint8Array(await sparse.arrayBuffer());
        assert.deepEqual(new Uint8Array(await workerSparse.arrayBuffer()), reference);
        // Keep the muxer's actual child bytes and all file coordinates. Both
        // deployments must emit the same gap map for the streaming size marker.
        const size = sourceBytes.slice(start + 4, start + 4 + width);
        sourceBytes.fill(255, start + 4, start + 4 + width);
        sourceBytes[start + 4] = 255 >>> (width - 1);
        try {
          const unknown = await fetch(window, request);
          /** @type {Awaited<ReturnType<Miniflare['dispatchFetch']>>} */
          const unknownWorker = await edge.dispatchFetch(delegated.href, { headers: { Origin: playerOrigin } });
          for (const response of [unknown, unknownWorker]) {
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('X-Stream-Window-Layout'), 'sparse');
            assert.deepEqual(new Uint8Array(await response.arrayBuffer()), reference);
          }
        } finally {
          sourceBytes.set(size, start + 4);
        }
        parts.push(part);
        next = end;
      }
      if (next < sourceBytes.byteLength) parts.push(await fetchRaw(next, sourceBytes.byteLength));
      const stitched = concatUint8Arrays(parts, parts.reduce((size, part) => size + part.byteLength, 0));
      assert.ok(Buffer.from(stitched).includes(font), 'Changing audio tracks must preserve attachments');
      await writeFile(switchedMkv, stitched);

      await execFileAsync('ffmpeg', [
        '-v', 'error',
        '-err_detect', 'crccheck+bitstream+buffer',
        '-i', switchedMkv,
        '-map', '0:v:0', '-map', '0:a:0', '-map', '0:a:1',
        '-f', 'null', '-',
      ]);

      const { stdout: switchedProbe } = await execFileAsync('ffprobe', [
        '-v', 'error',
        '-count_packets',
        '-show_entries', 'stream=index,nb_read_packets',
        '-of', 'json',
        switchedMkv,
      ]);
      const switchedParsed = JSON.parse(switchedProbe);
      assert.equal(Number(switchedParsed.streams[0].nb_read_packets), 96);
      assert.ok(Number(switchedParsed.streams[1].nb_read_packets) > 0, 'Track 2 active in first Cluster window');
      assert.ok(Number(switchedParsed.streams[2].nb_read_packets) > 0, 'Track 3 active after mid-stream hot-switch');
    } finally {
      await edge?.dispose();
      await new Promise(resolve => proxyServer.close(() => resolve(undefined)));
      await new Promise(resolve => originServer.close(() => resolve(undefined)));
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('Node proxy server propagates mid-stream client abort to upstream without leaking open connections', async () => {
  let upstreamClosed = false;
  const upstreamClosedPromise = new Promise(resolve => {
    const slowOrigin = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(new Uint8Array(4096));
      const timer = setInterval(() => {
        if (!res.destroyed) res.write(new Uint8Array(4096));
      }, 25);
      const cleanup = () => {
        clearInterval(timer);
        upstreamClosed = true;
        slowOrigin.close(() => resolve(undefined));
      };
      req.once('close', cleanup);
      res.once('close', cleanup);
    });

    slowOrigin.listen(0, '127.0.0.1', async () => {
      const secret = 'abort-propagation-secret-key-2026!!';
      const proxy = createNodeProxyServer({
        env: {
          PROXY_SIGNING_SECRET: secret,
          ALLOW_PRIVATE_UPSTREAM: 'true',
        },
      });
      await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(undefined)));
      const oAddr = slowOrigin.address();
      const pAddr = proxy.address();
      assert.ok(oAddr && typeof oAddr === 'object' && pAddr && typeof pAddr === 'object');

      const signed = await buildSignedProxyUrl({
        proxyBaseUrl: `http://127.0.0.1:${pAddr.port}`,
        upstreamUrl: `http://127.0.0.1:${oAddr.port}/infinite.bin`,
        signingSecret: secret,
      });

      const controller = new AbortController();
      const res = await fetch(signed, { signal: controller.signal });
      const reader = res.body?.getReader();
      assert.ok(reader);
      const first = await reader.read();
      assert.equal(first.done, false);
      controller.abort();
      await reader.cancel().catch(() => {});
      await new Promise(r => proxy.close(() => r(undefined)));
    });
  });

  await upstreamClosedPromise;
  assert.equal(upstreamClosed, true);
});
