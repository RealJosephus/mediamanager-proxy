// @ts-check

import assert from 'node:assert/strict';
import { bluRayWindow, makeElement, makeSimpleBlock, makeSubtitleBlockGroup, makeCluster, runWindow } from './cluster-window.mjs';
import test from 'node:test';
import {
  MatroskaClusterStripper,
  concatUint8Arrays,
  createMatroskaStripStream,
  stripMatroskaClusterBuffer,
} from '../src/index.mjs';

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
  const windowBuf = bluRayWindow();
  assert.ok(windowBuf.byteLength > 4 * 1024 * 1024);
  for (let i = 0; i < 10; i++) runWindow(windowBuf);
  const iterations = 40;
  const start = process.threadCpuUsage();
  for (let i = 0; i < iterations; i++) runWindow(windowBuf);
  const cpu = process.threadCpuUsage(start);
  const avgMs = (cpu.user + cpu.system) / (iterations * 1000);

  const lastResult = runWindow(windowBuf);
  assert.equal(lastResult.retainedBlocks, 96);
  assert.equal(lastResult.strippedBlocks, 32);
  assert.equal(lastResult.retainedBytes, lastResult.emitted);
  assert.ok(avgMs < 2, `Expected < 2 ms CPU per 4 MiB Cluster window, measured ${avgMs.toFixed(3)} ms`);
});

test('rejects empty keepTracks configuration', () => {
  assert.throws(() => new MatroskaClusterStripper([]), /keepTracks/);
});
