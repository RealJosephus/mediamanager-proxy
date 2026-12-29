// @ts-check

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Miniflare } from 'miniflare';
import { buildSignedProxyUrl, concatUint8Arrays, MatroskaClusterStripper } from '../src/index.mjs';
import { workerManifestModules } from './worker-modules.mjs';
import { createNodeProxyServer } from '../src/node-server.mjs';

const execFileAsync = promisify(execFile);

/** Walk finite FFmpeg elements independently of the streaming parser.
 * A Cluster signature inside an attachment or frame is ordinary data.
 * @param {Uint8Array} bytes */
function* elements(bytes, start = 0, limit = bytes.length) {
  while (start < limit) {
    const idWidth = Math.clz32(bytes[start]) - 23;
    assert.ok(idWidth >= 1 && idWidth <= 4 && start + idWidth < limit);
    let id = 0;
    for (let i = 0; i < idWidth; i++) id = id * 256 + bytes[start + i];
    const size = start + idWidth;
    const width = Math.clz32(bytes[size]) - 23;
    assert.ok(width >= 1 && width <= 8 && size + width <= limit);
    let length = bytes[size] & (255 >> width);
    for (let i = 1; i < width; i++) length = length * 256 + bytes[size + i];
    const payload = size + width, end = payload + length;
    assert.ok(length < 2 ** (7 * width) - 1 && end <= limit);
    yield { id, start, payload, end, width };
    start = end;
  }
}

/** @param {Uint8Array} bytes */
function findClusterWindows(bytes) {
  const segments = [...elements(bytes)].filter(element => element.id === 0x18538067);
  assert.equal(segments.length, 1);
  const { payload, end } = segments[0];
  const children = [...elements(bytes, payload, end)];
  const windows = children.filter(element => element.id === 0x1f43b675);
  const cues = children.find(element => element.id === 0x1c53bb6b);
  assert.ok(cues);
  const indexed = new Set();
  for (const point of elements(bytes, cues.payload, cues.end)) {
    if (point.id !== 0xbb) continue;
    for (const position of elements(bytes, point.payload, point.end)) {
      if (position.id !== 0xb7) continue;
      const field = [...elements(bytes, position.payload, position.end)].find(element => element.id === 0xf1);
      assert.ok(field);
      const start = payload + bytes.subarray(field.payload, field.end).reduce((sum, byte) => sum * 256 + byte, 0);
      assert.ok(windows.some(window => window.start === start), 'CueClusterPosition must land on an actual Cluster');
      indexed.add(start);
    }
  }
  assert.ok(indexed.size >= 2, 'The fixture must exercise indexed seeks');
  return windows;
}

/** Restore source coordinates as the client would. A real demuxer must
 * be able to seek with the original Segment size, Cues and relative offsets.
 * @param {Uint8Array} original @param {Uint8Array} sparse @param {Uint8Array} compact @param {number[]} keepTracks */
function restoreWindow(original, sparse, compact, keepTracks) {
  const verifier = MatroskaClusterStripper.verifyWindow({
    keepTracks, windowLength: original.length, preserveOffsets: true, encodedLength: sparse.length,
  });
  for (let at = 0; at < sparse.length; at += 1237) verifier.push(sparse.subarray(at, at + 1237));
  verifier.finish();
  const window = new Uint8Array(original.length);
  const [cluster] = elements(original);
  let at = cluster.payload, compactAt = 12;
  window.set(original.subarray(0, at));
  assert.deepEqual([...sparse.subarray(0, 12)], [0x1f, 0x43, 0xb6, 0x75, 1, 255, 255, 255, 255, 255, 255, 255]);
  for (const { id, start, payload, end } of elements(sparse, 12)) {
    if (id !== 0xec) {
      const retained = sparse.subarray(start, end);
      assert.deepEqual(retained, original.subarray(at, at + retained.length));
      assert.deepEqual(retained, compact.subarray(compactAt, compactAt + retained.length));
      window.set(retained, at);
      at += retained.length;
      compactAt += retained.length;
      continue;
    }
    assert.equal(end - start, 6);
    const length = new DataView(sparse.buffer, sparse.byteOffset + payload, 4).getUint32(0);
    assert.ok(length >= 2 && length <= window.length - at);
    let width = 1;
    while (length - width - 1 >= 2 ** (7 * width) - 1) width++;
    let size = length - width - 1;
    window[at] = 0xec;
    for (let i = width; i > 0; --i) { window[at + i] = size & 255; size >>>= 8; }
    window[at + 1] |= 1 << (8 - width);
    at += length;
  }
  assert.equal(at, original.length);
  assert.equal(compactAt, compact.length);
  return window;
}

/** Both editions have the original byte coordinates but different packets.
 * The player sees only the relay, even when the VFS sends it to another host.
 * @param {Miniflare} worker @param {string} proxyBaseUrl @param {string} signingSecret
 * @param {string} original @param {string} switched @param {Uint8Array} bytes @param {Uint8Array} replaced
 * @param {{start:number, end:number}} first */
async function checkStorageRedirects(worker, proxyBaseUrl, signingSecret, original, switched, bytes, replaced, first) {
  /** @type {import('node:http').Server[]} */
  const servers = [];
  /** @param {import('node:http').RequestListener} serve */
  async function listen(serve) {
    const server = createServer(serve);
    servers.push(server);
    await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
  }
  try {
    /** @type {string[]} */
    const origins = [];
    for (const file of [original, switched]) {
      origins.push(await listen((req, res) => {
        const range = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? '');
        if (req.headers.authorization || !req.url?.includes('?signed=one%2Btwo&signed=') || !range) {
          res.writeHead(403).end(); return;
        }
        // The relay must never expose or accept the origin's own marker.
        res.setHeader('X-Stream-Storage-Origin', 'untrusted');
        const start = Number(range[1]), end = Number(range[2]);
        if (start >= bytes.length) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end(); return;
        }
        res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
          'Content-Type': 'video/x-matroska', 'Content-Length': end - start + 1 });
        if (req.method === 'HEAD') res.end();
        else createReadStream(file, { start, end }).pipe(res);
      }));
    }
    let active = 0, rotation = 0;
    const gateway = await listen((req, res) => {
      if (req.headers.authorization !== 'Bearer storage') { res.writeHead(403).end(); return; }
      res.writeHead(307, { Location: origins[active] + '/file-' + ++rotation + '.mkv?signed=one%2Btwo&signed=' + rotation }).end();
    });
    const { start, end } = first;
    const span = start + '-' + (end - 1);
    const originalCluster = bytes.subarray(start, end), swappedCluster = replaced.subarray(start, end);
    assert.notDeepEqual(originalCluster, swappedCluster);
    /** @type {string | null} */
    let pinned = null;
    for (const [mode, request] of /** @type {const} */ ([
      ['server-proxy', fetch], ['redirect-proxy', worker.dispatchFetch.bind(worker)],
    ])) {
      active = 0;
      const ticket = () => buildSignedProxyUrl({ proxyBaseUrl, signingSecret, upstreamUrl: gateway + '/mount',
        sealUpstreamUrl: true, upstreamHeaders: { Authorization: 'Bearer storage' }, mode });
      const init = { headers: { Range: 'bytes=' + span } };
      const response = await request(await ticket(), init);
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('ETag'), null);
      assert.equal(response.headers.get('Last-Modified'), null);
      assert.match(response.headers.get('Access-Control-Expose-Headers') ?? '', /X-Stream-Storage-Origin/i);
      const marker = response.headers.get('X-Stream-Storage-Origin');
      assert.ok(marker && /^[\w-]{42}[AEIMQUYcgkosw048]$/u.test(marker));
      if (pinned) assert.equal(marker, pinned);
      pinned = marker;
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), originalCluster);
      const url = await ticket();
      const head = await request(url, { method: 'HEAD', ...init });
      assert.equal(head.status, 206);
      assert.equal(head.headers.get('X-Stream-Storage-Origin'), marker);
      const window = await request(url + '&window=' + span + '&layout=sparse&keepTracks=1,2,4');
      assert.equal(window.status, 200);
      assert.equal(window.headers.get('X-Stream-Storage-Origin'), marker);
      assert.equal(window.headers.get('X-Stream-Source-ETag'), null);
      assert.ok((await window.arrayBuffer()).byteLength < originalCluster.length);
      active = 1;
      const other = await request(url, init);
      assert.equal(other.status, 206);
      const changed = other.headers.get('X-Stream-Storage-Origin');
      assert.ok(changed && changed !== marker);
      assert.deepEqual(new Uint8Array(await other.arrayBuffer()), swappedCluster);
      const eof = await request(url, { headers: { Range: 'bytes=' + bytes.length + '-' + (bytes.length + 1) } });
      assert.equal(eof.status, 416);
      assert.equal(eof.headers.get('X-Stream-Storage-Origin'), changed);
      assert.equal((await eof.arrayBuffer()).byteLength, 0);
    }
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(() => resolve(undefined)))));
  }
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
    const font = Buffer.concat([Buffer.from('subset-fixture'), Buffer.alloc(65536, 0xa3),
      Buffer.from([0xa0, 0x84, 0x83, 0, 0, 0, 0x1f, 0x43, 0xb6, 0x75, 0x83, 0xe7, 0x81, 0])]);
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
    const last = fontOffset + font.length - 1;
    const combinedRange = 'bytes=0-63,' + fontOffset + '-' + last;
    const combined = Buffer.concat([
      Buffer.from('--mkv\r\nContent-Range: bytes 0-63/' + sourceBytes.length + '\r\n\r\n'),
      sourceBytes.subarray(0, 64),
      Buffer.from('\r\n--mkv\r\nContent-Range: bytes ' + fontOffset + '-' + last + '/' + sourceBytes.length + '\r\n\r\n'),
      sourceBytes.subarray(fontOffset, last + 1), Buffer.from('\r\n--mkv--\r\n'),
    ]);

    let activeInput = false, privateReads = 0, login = 'viewer-session', selectedAudio = 1;
    /** @type {string[]} */
    const playbackChecks = [];
    const originServer = createServer((req, res) => {
      if (req.url === '/private.mkv') {
        privateReads++;
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (req.headers.authorization !== 'Bearer approved') { res.writeHead(404).end('private storage path'); return; }
      }
      if (req.url?.startsWith('/api/')) {
        if (req.headers['x-emby-token'] !== login) { res.writeHead(401).end('inactive media login'); return; }
        const params = new URL(req.url, 'http://localhost').searchParams;
        if (req.url === '/api/Users/Me') {
          res.end(JSON.stringify({ Id: 'viewer', Policy: { EnableMediaPlayback: true } })); return;
        }
        if (req.url.startsWith('/api/Items/movie/PlaybackInfo?')) {
          playbackChecks.push(params.get('AudioStreamIndex') ?? '');
          res.end(JSON.stringify({ MediaSources: [{ Id: 'edition', Container: info.format.format_name, SupportsDirectPlay: true,
            ...(activeInput && { LiveStreamId: 'live-input', RequiresClosing: true }),
            MediaStreams: mediaStreams }] })); return;
        }
        if (!req.url.startsWith('/api/Videos/movie/stream?')) { res.writeHead(404).end(); return; }
        if (params.get('PlaySessionId') !== 'playing-' + selectedAudio || params.get('MediaSourceId') !== 'edition'
          || params.get('Static') !== 'true' || req.headers['if-range'] !== '"origin-mkv"'
          || req.headers['user-agent'] !== 'Jellyfin for Android/2.7.3 (Linux;Android 13) AndroidXMedia3/1.8.0') {
          res.writeHead(403).end(); return;
        }
      }
      const range = req.headers.range;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'video/x-matroska');
      res.setHeader('ETag', '"origin-mkv"');
      if (range === combinedRange) {
        res.writeHead(206, { 'Content-Type': 'multipart/byteranges; boundary=mkv', 'Content-Length': combined.length });
        res.end(req.method === 'HEAD' ? undefined : combined);
        return;
      }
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
      // The storage path and file extent alone cannot identify an account.
      // Recheck both a cached-looking denial and a successful original read.
      const privateFile = new URL('/private.mkv', upstreamUrl).href;
      for (const [mode, request] of /** @type {const} */ ([
        ['server-proxy', fetch], ['redirect-proxy', edge.dispatchFetch.bind(edge)],
      ])) {
        for (const token of ['denied', 'approved', 'denied', 'approved']) {
          const account = await buildSignedProxyUrl({ proxyBaseUrl, upstreamUrl: privateFile,
            signingSecret: secret, sealUpstreamUrl: true, mode, mediaScope: 'raw', upstreamHeaders: { Authorization: 'Bearer ' + token } });
          const response = await request(account, { headers: {
            Range: 'bytes=0-63', Origin: playerOrigin, Authorization: 'Bearer approved',
          } });
          assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
          assert.equal(response.headers.get('Access-Control-Allow-Origin'), playerOrigin);
          if (token === 'approved') {
            assert.equal(response.status, 206);
            assert.equal(response.headers.get('X-Stream-Strip-Mode'), mode);
            assert.deepEqual(new Uint8Array(await response.arrayBuffer()), sourceBytes.subarray(0, 64));
          } else {
            assert.equal(response.status, 404);
            assert.equal(await response.text(), '');
          }
        }
      }
      assert.equal(privateReads, 8);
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
      const issuer = edge;
      const requestTicket = (token = 'viewer-session') => issuer.dispatchFetch(source + 'mediamanager-proxy/tickets', {
        method: 'POST', headers: { Origin: playerOrigin, 'Content-Type': 'application/json', 'X-Emby-Token': token },
        body: JSON.stringify({ itemId: 'movie', mediaSourceId: 'edition', userId: 'viewer', audioStreamIndex: selectedAudio, audioStreamIndices,
          playSessionId: 'playing-' + selectedAudio, deviceId: 'test-device', directPlayProfile: {
            Container: 'mkv,matroska,webm', VideoCodec: 'h264', AudioCodec: selectedAudio === 1 ? 'flac' : 'pcm_s24le',
          } }),
      });
      async function authorize() {
        const issued = await requestTicket(login);
        assert.equal(issued.status, 200);
        const approval = /** @type {{endpoint: string, audioStreamIndices: number[]}} */ (await issued.json());
        assert.deepEqual(approval.audioStreamIndices, audioStreamIndices);
        return approval.endpoint;
      }
      // The server can expose a capture in progress and its finished
      // library file with the same edition ID and embedded streams.
      activeInput = true;
      const following = await requestTicket();
      assert.equal(following.status, 403);
      assert.equal(await following.text(), '');
      activeInput = false;
      let endpoint = await authorize();
      assert.deepEqual(playbackChecks, ['1', '1']);
      const fontRead = { headers: { Origin: playerOrigin, Range: `bytes=${fontOffset}-${last}`, 'If-Range': '"origin-mkv"' } };
      const combinedRead = { headers: { ...fontRead.headers, Range: combinedRange } };
      for (const response of [await fetch(signedUrl, combinedRead), await edge.dispatchFetch(signedUrl, combinedRead)]) {
        assert.equal(response.status, 206);
        assert.equal(response.headers.get('Content-Type'), 'multipart/byteranges; boundary=mkv');
        assert.equal(response.headers.get('Content-Length'), String(combined.length));
        assert.equal(response.headers.get('Content-Range'), null);
        assert.equal(response.headers.get('X-Stream-Stripped-Bytes'), '0');
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), combined);
      }
      const unbounded = await edge.dispatchFetch(endpoint, combinedRead);
      assert.equal(unbounded.status, 400, 'A delegated profile accepts only one bounded range per read');
      await unbounded.arrayBuffer();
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
      const windowRead = { headers: { Origin: playerOrigin, 'If-Range': '"origin-mkv"' } };
      /** @type {{endpoint: string, query: string, bytes: Uint8Array}[]} */
      const selections = [];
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
        if (index === 1) {
          // A different embedded track opens a fresh playback decision.
          // The file, attachment offsets and source version stay the same.
          selectedAudio = 2;
          endpoint = await authorize();
          assert.deepEqual(playbackChecks, ['1', '1', '2']);
          assert.notEqual(endpoint, selections[0].endpoint);
          const fontAgain = await edge.dispatchFetch(endpoint, fontRead);
          assert.equal(fontAgain.status, 206);
          assert.equal(fontAgain.headers.get('Content-Range'), `bytes ${fontOffset}-${last}/${sourceBytes.length}`);
          assert.deepEqual(Buffer.from(await fontAgain.arrayBuffer()), font);
        }
        const delegated = new URL(endpoint);
        delegated.searchParams.set('window', `${start}-${end - 1}`);
        delegated.searchParams.set('keepTracks', index ? '1,3,4' : '1,2,4');
        /** @type {Awaited<ReturnType<Miniflare['dispatchFetch']>>} */
        const edgeWindow = await edge.dispatchFetch(delegated.href, windowRead);
        assert.equal(edgeWindow.status, 200);
        assert.equal(edgeWindow.headers.get('X-Stream-Strip-Mode'), 'client-proxy');
        assert.equal(edgeWindow.headers.get('X-Stream-Source-ETag'), '"origin-mkv"');
        assert.equal(edgeWindow.headers.get('X-Stream-Keep-Tracks'), index ? '1,3,4' : '1,2,4');
        assert.equal(edgeWindow.headers.get('X-Stream-Raw-Bytes'), String(end - start));
        assert.deepEqual(new Uint8Array(await edgeWindow.arrayBuffer()), part);
        window.searchParams.set('layout', 'sparse');
        delegated.searchParams.set('layout', 'sparse');
        const sparse = await fetch(window, request);
        /** @type {Awaited<ReturnType<Miniflare['dispatchFetch']>>} */
        const workerSparse = await edge.dispatchFetch(delegated.href, windowRead);
        for (const response of [sparse, workerSparse]) {
          assert.equal(response.status, 200);
          assert.equal(response.headers.get('X-Stream-Raw-Bytes'), String(end - start));
          assert.equal(response.headers.get('X-Stream-Window-Layout'), 'sparse');
          assert.match(response.headers.get('Access-Control-Expose-Headers') ?? '', /X-Stream-Window-Layout/i);
        }
        const reference = new Uint8Array(await sparse.arrayBuffer());
        assert.deepEqual(new Uint8Array(await workerSparse.arrayBuffer()), reference);
        if (index < 2) selections.push({ endpoint, query: delegated.href.slice(endpoint.length), bytes: reference });
        // Keep the muxer's actual child bytes and all file coordinates. Both
        // deployments must emit the same gap map for the streaming size marker.
        const size = sourceBytes.slice(start + 4, start + 4 + width);
        sourceBytes.fill(255, start + 4, start + 4 + width);
        sourceBytes[start + 4] = 255 >>> (width - 1);
        try {
          const unknown = await fetch(window, request);
          /** @type {Awaited<ReturnType<Miniflare['dispatchFetch']>>} */
          const unknownWorker = await edge.dispatchFetch(delegated.href, windowRead);
          for (const response of [unknown, unknownWorker]) {
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('X-Stream-Window-Layout'), 'sparse');
            assert.deepEqual(new Uint8Array(await response.arrayBuffer()), reference);
          }
        } finally {
          sourceBytes.set(size, start + 4);
        }
        const keep = index ? [1, 3, 4] : [1, 2, 4];
        // A server can grant the relay just one exact read. Switch to a
        // newly signed window when the user changes audio tracks.
        if (index < 2) {
          for (const [mode, read] of /** @type {const} */ ([
            ['server-proxy', fetch], ['redirect-proxy', edge.dispatchFetch.bind(edge)],
          ])) {
            for (const method of /** @type {const} */ (['GET', 'HEAD'])) {
              const fixed = await buildSignedProxyUrl({ proxyBaseUrl, upstreamUrl, mode, signingSecret: secret,
                sealUpstreamUrl: true, ttlSeconds: 30, keepTracks: keep,
                mediaScope: { start, end: end - 1, layout: 'sparse', method } });
              assert.equal((await read(fixed + '&strip=0', { method })).status, 400);
              const limited = await read(fixed, { ...windowRead, method });
              assert.equal(limited.status, 200);
              assert.equal(limited.headers.get('X-Stream-Keep-Tracks'), keep.join(','));
              assert.equal(limited.headers.get('X-Stream-Source-ETag'), '"origin-mkv"');
              assert.deepEqual(new Uint8Array(await limited.arrayBuffer()), method === 'HEAD' ? new Uint8Array() : reference);
            }
          }
        }
        const compact = MatroskaClusterStripper.verifyWindow({ keepTracks: keep, windowLength: end - start, encodedLength: part.length });
        compact.push(part);
        compact.finish();
        parts.push(restoreWindow(sourceBytes.subarray(start, end), reference, part, keep));
        next = end;
      }
      // Revoke the source login while both selections still have valid
      // tickets. Neither a range nor an indexed read may reuse cached media.
      login = 'replacement-session';
      for (const prior of selections) {
        for (const denied of [await edge.dispatchFetch(prior.endpoint, fontRead),
          await edge.dispatchFetch(prior.endpoint + prior.query, windowRead)]) {
          assert.equal(denied.status, 401);
          assert.equal(denied.headers.get('Content-Range'), null);
          assert.equal(denied.headers.get('X-Stream-Window-Range'), null);
          assert.equal(await denied.text(), '');
        }
      }
      const stale = await requestTicket();
      assert.equal(stale.status, 401);
      assert.equal(await stale.text(), '');
      const replacement = await authorize();
      assert.deepEqual(playbackChecks, ['1', '1', '2', '2']);
      const resumed = await edge.dispatchFetch(replacement + selections[1].query, windowRead);
      assert.equal(resumed.status, 200);
      assert.deepEqual(new Uint8Array(await resumed.arrayBuffer()), selections[1].bytes);
      const resumedFont = await edge.dispatchFetch(replacement, fontRead);
      assert.equal(resumedFont.status, 206);
      assert.deepEqual(Buffer.from(await resumedFont.arrayBuffer()), font);
      if (next < sourceBytes.byteLength) parts.push(await fetchRaw(next, sourceBytes.byteLength));
      const stitched = concatUint8Arrays(parts, parts.reduce((size, part) => size + part.byteLength, 0));
      assert.equal(stitched.length, sourceBytes.length);
      assert.ok(Buffer.from(stitched).includes(font), 'Changing audio tracks must preserve attachments');
      await writeFile(switchedMkv, stitched);
      await checkStorageRedirects(edge, proxyBaseUrl, secret, sourceMkv, switchedMkv, sourceBytes, stitched, windows[0]);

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

      /** @param {string} path */
      async function packets(path) {
        const probe = await execFileAsync('ffprobe', ['-v', 'error', '-show_packets', '-show_data_hash', 'sha256',
          '-show_entries', 'packet=stream_index,pts,pos,size,data_hash', '-of', 'json', path]);
        return /** @type {{stream_index: number, pts: number, pos: string, size: string, data_hash: string}[]} */ (JSON.parse(probe.stdout).packets);
      }
      const originalPackets = await packets(sourceMkv);
      assert.ok(originalPackets.length > 96);
      for (const packet of originalPackets) {
        assert.ok(Number.isSafeInteger(Number(packet.pos)));
        assert.match(packet.data_hash, /^SHA256:[\da-f]{64}$/iu);
      }
      assert.deepEqual(await packets(switchedMkv), originalPackets.filter(packet =>
        packet.stream_index !== (Number(packet.pos) < windows[0].end ? 2 : 1)));
      for (const position of ['2.125', '0.125']) {
        /** @param {string} path */
        const video = async path => (await execFileAsync('ffmpeg', ['-v', 'error', '-ss', position, '-i', path,
          '-map', '0:v:0', '-frames:v', '8', '-threads:v', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'], { encoding: 'buffer' })).stdout;
        const expected = await video(sourceMkv);
        assert.equal(expected.length, 160 * 90 * 3 / 2 * 8);
        assert.deepEqual(await video(switchedMkv), expected);
      }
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
