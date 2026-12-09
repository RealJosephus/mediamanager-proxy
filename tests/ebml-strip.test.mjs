// @ts-check

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  MatroskaClusterStripper,
  concatUint8Arrays,
  createMatroskaStripStream,
  stripMatroskaClusterBuffer,
} from '../src/index.mjs';

/**
 * Encode an unsigned integer as an EBML VINT size of automatic width (1..8 bytes).
 * @param {number} size
 * @returns {Uint8Array}
 */
function encodeEbmlSize(size) {
  if (size < 0x7f) return new Uint8Array([0x80 | size]);
  if (size < 0x3fff) return new Uint8Array([0x40 | (size >> 8), size & 0xff]);
  if (size < 0x1fffff) return new Uint8Array([0x20 | (size >> 16), (size >> 8) & 0xff, size & 0xff]);
  return new Uint8Array([
    0x10 | ((size >>> 24) & 0x0f),
    (size >>> 16) & 0xff,
    (size >>> 8) & 0xff,
    size & 0xff,
  ]);
}

/**
 * @param {number[]} idBytes
 * @param {Uint8Array} payload
 * @returns {Uint8Array}
 */
function makeElement(idBytes, payload) {
  const id = new Uint8Array(idBytes);
  const sz = encodeEbmlSize(payload.byteLength);
  return concatUint8Arrays([id, sz, payload], id.byteLength + sz.byteLength + payload.byteLength);
}

/**
 * @param {number} trackNumber
 * @param {number} timecode
 * @param {number} payloadBytes
 * @param {number} fillByte
 */
function makeSimpleBlock(trackNumber, timecode, payloadBytes, fillByte) {
  const body = new Uint8Array(4 + payloadBytes);
  body[0] = 0x80 | trackNumber;
  body[1] = (timecode >> 8) & 0xff;
  body[2] = timecode & 0xff;
  body[3] = 0x80; // keyframe
  body.fill(fillByte, 4);
  return makeElement([0xa3], body);
}

/**
 * Build a BlockGroup (0xA0) with BlockDuration (0x9B) before Block (0xA1), matching subtitle blocks.
 * @param {number} trackNumber
 * @param {number} durationMs
 * @param {string} text
 */
function makeSubtitleBlockGroup(trackNumber, durationMs, text) {
  const textBytes = new TextEncoder().encode(text);
  const blockBody = new Uint8Array(4 + textBytes.byteLength);
  blockBody[0] = 0x80 | trackNumber;
  blockBody[1] = 0;
  blockBody[2] = 10;
  blockBody[3] = 0;
  blockBody.set(textBytes, 4);
  const durationEl = makeElement([0x9b], new Uint8Array([(durationMs >> 8) & 0xff, durationMs & 0xff]));
  const blockEl = makeElement([0xa1], blockBody);
  return makeElement([0xa0], concatUint8Arrays([durationEl, blockEl], durationEl.byteLength + blockEl.byteLength));
}

/**
 * @param {number} timestampMs
 * @param {Uint8Array[]} children
 * @param {{ withCrcAndPrevSize?: boolean }} [opts]
 */
function makeCluster(timestampMs, children, opts = {}) {
  const parts = [];
  if (opts.withCrcAndPrevSize) {
    parts.push(makeElement([0xbf], new Uint8Array([0xde, 0xad, 0xbe, 0xef])));
    parts.push(makeElement([0xab], new Uint8Array([0x00, 0x10])));
    parts.push(makeElement([0xa7], new Uint8Array([0x00, 0x20])));
  }
  parts.push(makeElement([0xe7], new Uint8Array([(timestampMs >> 8) & 0xff, timestampMs & 0xff])));
  parts.push(...children);
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  return makeElement([0x1f, 0x43, 0xb6, 0x75], concatUint8Arrays(parts, total));
}

test('strips unselected SimpleBlock and BlockGroup tracks identically across 1-byte, 7-byte, and whole-buffer chunks', async () => {
  const ebmlHeader = makeElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array([0x42, 0x86, 0x81, 0x01]));
  const infoEl = makeElement([0x15, 0x49, 0xa9, 0x66], new Uint8Array([0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]));

  // Cluster 1: mixed tracks 1 (video), 2 (kept audio), 3 (stripped TrueHD), 5 (kept subtitle), 6 (stripped subtitle)
  const cluster1 = makeCluster(0, [
    makeSimpleBlock(1, 0, 1024, 0x11),
    makeSimpleBlock(2, 0, 256, 0x22),
    makeSimpleBlock(3, 0, 4096, 0x33),
    makeSubtitleBlockGroup(5, 1500, 'Hello retained subtitle'),
    makeSubtitleBlockGroup(6, 1500, 'Dropped commentary subtitle'),
  ], { withCrcAndPrevSize: true });

  // Cluster 2: contains ONLY stripped track 3 -> entire empty Cluster shell must be suppressed!
  const cluster2AllStripped = makeCluster(1000, [
    makeSimpleBlock(3, 0, 2048, 0x33),
  ], { withCrcAndPrevSize: true });

  // Cluster 3: retained tracks 1 and 2
  const cluster3 = makeCluster(2000, [
    makeSimpleBlock(1, 0, 512, 0x44),
    makeSimpleBlock(3, 20, 2048, 0x33),
    makeSimpleBlock(2, 20, 128, 0x55),
  ]);

  const cuesEl = makeElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array([0xbb, 0x83, 0xb3, 0x81, 0x00]));
  const segChildren = [infoEl, cluster1, cluster2AllStripped, cluster3, cuesEl];
  const segPayload = concatUint8Arrays(segChildren, segChildren.reduce((s, b) => s + b.byteLength, 0));
  const segment = makeElement([0x18, 0x53, 0x80, 0x67], segPayload);
  const fullMkv = concatUint8Arrays([ebmlHeader, segment], ebmlHeader.byteLength + segment.byteLength);

  const whole = stripMatroskaClusterBuffer(fullMkv, [1, 2, 5]);
  assert.equal(whole.stats.rawBytes, fullMkv.byteLength);
  assert.equal(whole.stats.clustersEmitted, 2, 'Empty stripped cluster must not emit a blockless unknown-size Cluster');
  assert.equal(whole.stats.retainedBlocks, 5);
  assert.equal(whole.stats.strippedBlocks, 4);
  assert.deepEqual(whole.stats.strippedTrackNumbers, [3, 6]);
  assert.ok(whole.stats.strippedBytes > 8000);
  assert.ok(whole.output.byteLength < fullMkv.byteLength - 8000);

  // Verify Segment header was rewritten to EBML unknown size 0x01FFFFFFFFFFFFFF
  const segPos = ebmlHeader.byteLength;
  assert.deepEqual(
    [...whole.output.subarray(segPos, segPos + 12)],
    [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  );

  // Verify chunk-size invariance across 1-byte, 7-byte, and 61-byte streaming TransformStream feeds
  for (const step of [1, 7, 61, 512]) {
    const { stream, getStats } = createMatroskaStripStream({ keepTracks: [1, 2, 5] });
    /** @type {Uint8Array[]} */
    const chunks = [];
    const readerTask = (async () => {
      const reader = stream.readable.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    })();

    const writer = stream.writable.getWriter();
    for (let i = 0; i < fullMkv.byteLength; i += step) {
      await writer.write(fullMkv.subarray(i, Math.min(fullMkv.byteLength, i + step)));
    }
    await writer.close();
    await readerTask;

    const streamed = concatUint8Arrays(chunks, chunks.reduce((s, c) => s + c.byteLength, 0));
    assert.deepEqual(streamed, whole.output, `Output mismatch at chunk size ${step}`);
    assert.deepEqual(getStats(), whole.stats, `Stats mismatch at chunk size ${step}`);
  }
});

test('single 4 MiB Blu-ray Cluster window strips redundant lossless tracks in < 2 ms CPU time', () => {
  const blocks = [];
  // 32 video blocks (64 KiB each = 2 MiB) + 64 primary audio blocks (4 KiB = 256 KiB) + 32 TrueHD blocks (64 KiB = 2 MiB)
  for (let i = 0; i < 32; i++) {
    blocks.push(makeSimpleBlock(1, i * 40, 65536, 0xaa));
    blocks.push(makeSimpleBlock(2, i * 40, 4096, 0xbb));
    blocks.push(makeSimpleBlock(2, i * 40 + 20, 4096, 0xbb));
    blocks.push(makeSimpleBlock(3, i * 40, 65536, 0xcc));
  }
  const windowBuf = makeCluster(4000, blocks, { withCrcAndPrevSize: true });
  assert.ok(windowBuf.byteLength > 4 * 1024 * 1024);

  function runWindow() {
    const stripper = new MatroskaClusterStripper([1, 2]);
    let emitted = 0;
    for (let offset = 0; offset < windowBuf.byteLength; offset += 64 * 1024) {
      stripper.push(windowBuf.subarray(offset, offset + 64 * 1024), chunk => { emitted += chunk.byteLength; });
    }
    return { ...stripper.stats(), emitted };
  }
  for (let i = 0; i < 10; i++) runWindow();
  const iterations = 40;
  const start = process.threadCpuUsage();
  for (let i = 0; i < iterations; i++) runWindow();
  const cpu = process.threadCpuUsage(start);
  const avgMs = (cpu.user + cpu.system) / (iterations * 1000);

  const lastResult = runWindow();
  assert.equal(lastResult.retainedBlocks, 96);
  assert.equal(lastResult.strippedBlocks, 32);
  assert.equal(lastResult.retainedBytes, lastResult.emitted);
  assert.ok(avgMs < 2, `Expected < 2 ms CPU per 4 MiB Cluster window, measured ${avgMs.toFixed(3)} ms`);
});

test('rejects empty keepTracks configuration', () => {
  assert.throws(() => new MatroskaClusterStripper([]), /keepTracks/);
});
