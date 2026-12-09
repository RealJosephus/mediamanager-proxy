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
import { createNodeProxyServer } from '../src/node-server.mjs';

const execFileAsync = promisify(execFile);

/**
 * Locate all Cluster (`0x1F 0x43 0xB6 0x75`) byte offsets in a Matroska buffer.
 * @param {Uint8Array} bytes
 * @returns {number[]}
 */
function findClusterOffsets(bytes) {
  const offsets = [];
  for (let i = 0; i <= bytes.byteLength - 4; i++) {
    if (bytes[i] === 0x1f && bytes[i + 1] === 0x43 && bytes[i + 2] === 0xb6 && bytes[i + 3] === 0x75) {
      offsets.push(i);
    }
  }
  return offsets;
}

test('real FFmpeg multi-track Matroska stripped over HTTP decodes losslessly via ffprobe and ffmpeg CRC verification', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'mm-proxy-mkv-'));
  const sourceMkv = join(workDir, 'multi-track.mkv');
  const subsSrt = join(workDir, 'subs.srt');
  const strippedMkv = join(workDir, 'stripped.mkv');
  const switchedMkv = join(workDir, 'stitched-switched.mkv');

  try {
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
      sourceMkv,
    ]);

    const sourceBytes = new Uint8Array(await readFile(sourceMkv));
    assert.ok(sourceBytes.byteLength > 200_000, 'Expected bulky multi-track Matroska fixture');

    const originServer = createServer((req, res) => {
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
          res.setHeader('Content-Length', String(slice.byteLength));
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

    try {
      const originAddr = originServer.address();
      const proxyAddr = proxyServer.address();
      assert.ok(originAddr && typeof originAddr === 'object');
      assert.ok(proxyAddr && typeof proxyAddr === 'object');

      const upstreamUrl = `http://127.0.0.1:${originAddr.port}/movie.mkv`;
      const proxyBaseUrl = `http://127.0.0.1:${proxyAddr.port}`;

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
      const savedRatio = 1 - strippedBytes.byteLength / sourceBytes.byteLength;
      assert.ok(
        savedRatio > 0.5,
        `Expected >50% bandwidth savings from stripping 6ch PCM track, got ${(savedRatio * 100).toFixed(1)}%`,
      );

      const modules = await Promise.all(['worker.mjs', 'proxy-handler.mjs', 'crypto-ticket.mjs', 'ebml-strip.mjs'].map(async name =>
        [name, { type: /** @type {const} */ ('esm'), contents: await readFile(new URL('../src/' + name, import.meta.url), 'utf8') }]));
      const edge = new Miniflare({ cf: false, workers: [{ config: {
        name: 'mediamanager-proxy', compatibilityDate: '2026-10-01',
        manifest: { mainModule: 'worker.mjs', modules: Object.fromEntries(modules) },
        env: { PROXY_SIGNING_SECRET: { type: 'text', value: secret }, ALLOW_PRIVATE_UPSTREAM: { type: 'text', value: 'true' } },
      } }] });
      try {
        const edgeResponse = await edge.dispatchFetch(signedUrl);
        assert.equal(edgeResponse.status, 200);
        assert.deepEqual(new Uint8Array(await edgeResponse.arrayBuffer()), strippedBytes);
        const edgeRange = await edge.dispatchFetch(signedUrl, { headers: { Range: 'bytes=0-63' } });
        assert.equal(edgeRange.status, 206);
        assert.equal(edgeRange.headers.get('Content-Range'), `bytes 0-63/${sourceBytes.byteLength}`);
        assert.deepEqual(new Uint8Array(await edgeRange.arrayBuffer()), sourceBytes.subarray(0, 64));
      } finally { await edge.dispose(); }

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
      const clusterOffsets = findClusterOffsets(sourceBytes);
      assert.ok(clusterOffsets.length >= 2, 'Expected multiple Clusters in fixture');

      const headerUrl = new URL(signedUrl);
      headerUrl.searchParams.set('window', `0-${clusterOffsets[0] - 1}`);
      const headerPart = new Uint8Array(await (await fetch(headerUrl.href)).arrayBuffer());

      const win0Url = new URL(signedUrl);
      win0Url.searchParams.set('window', `${clusterOffsets[0]}-${clusterOffsets[1] - 1}`);
      const win0Res = await fetch(win0Url.href);
      assert.equal(win0Res.status, 200);
      const win0Part = new Uint8Array(await win0Res.arrayBuffer());
      assert.deepEqual(
        [...win0Part.subarray(0, 12)],
        [0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
      );

      // Hot-switch audio from Track 2 -> Track 3 starting at Cluster 1 via X-Stream-Strip-Tracks header!
      const win1Url = new URL(signedUrl);
      win1Url.searchParams.set('window', `${clusterOffsets[1]}-${sourceBytes.byteLength - 1}`);
      const win1Res = await fetch(win1Url.href, {
        headers: { 'X-Stream-Strip-Tracks': '1,3,4' },
      });
      assert.equal(win1Res.status, 200);
      const win1Part = new Uint8Array(await win1Res.arrayBuffer());

      const stitched = concatUint8Arrays(
        [headerPart, win0Part, win1Part],
        headerPart.byteLength + win0Part.byteLength + win1Part.byteLength,
      );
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
