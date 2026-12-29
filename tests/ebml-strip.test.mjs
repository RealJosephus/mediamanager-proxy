// @ts-check

import assert from 'node:assert/strict';
import { bluRayWindow, makeElement, makeSimpleBlock, makeSubtitleBlockGroup, makeCluster, runWindow } from './cluster-window.mjs';
import test from 'node:test';
import {
  MatroskaClusterStripper,
  concatUint8Arrays,
  createMatroskaStripStream,
  stripMatroskaBody,
  stripMatroskaClusterBuffer,
} from '../src/index.mjs';

test('a relay verifies selected blocks, laces and decoded sparse extents across fragmented transport', () => {
  const tiny = makeElement([0xec], new Uint8Array());
  const video = makeSimpleBlock(1, 0, 8, 77);
  const foreign = makeSimpleBlock(2, 0, 90, 12);
  const subtitle = makeSubtitleBlockGroup(3, 300, 'caption');
  const block = makeElement([0xa1], Uint8Array.of(0x81, 0, 1, 0x04, 1, 12, 31));
  const nested = makeElement([0xa0], concatUint8Arrays([tiny, block, tiny], block.length + 4));
  const input = makeCluster(0, [tiny, video, tiny, subtitle, nested, foreign]);
  const keepTracks = [1, 3];
  /** @param {Uint8Array} body @param {boolean} preserveOffsets @param {number} step
   * @param {number} [windowLength] @param {number[]} [selected] */
  const verify = (body, preserveOffsets, step, windowLength = input.length, selected = keepTracks) => {
    const verifier = MatroskaClusterStripper.verifyWindow({ keepTracks: selected, windowLength, preserveOffsets });
    for (let at = 0; at < body.length; at += step) verifier.push(body.subarray(at, at + step));
    verifier.finish();
  };
  const sparse = stripMatroskaClusterBuffer(input, keepTracks, { preserveOffsets: true }).output;
  const compact = stripMatroskaClusterBuffer(input, keepTracks, { preserveOffsets: false }).output;
  for (const step of [1, 2, 7, 23, input.length]) {
    verify(compact, false, step);
    verify(sparse, true, step);
    assert.throws(() => verify(input, false, step), /unknown-size/);
    assert.throws(() => verify(compact, true, step), /Incomplete filtered/);
    assert.throws(() => verify(sparse, false, step), /sparse/);
    assert.throws(() => verify(sparse, true, step, input.length, [1]), /Unexpected track/);
    assert.throws(() => verify(sparse, true, step, 17), /exceeded/);
    assert.throws(() => verify(sparse.subarray(0, -1), true, step), /Incomplete/);
    const damaged = sparse.slice();
    damaged.fill(255, -4);
    assert.throws(() => verify(damaged, true, step), /exceeded/);
    damaged.fill(0, -4);
    assert.throws(() => verify(damaged, true, step), /sparse/);
    const duplicate = Uint8Array.of(...compact, 0xe7, 0x81, 0);
    assert.throws(() => verify(duplicate, false, step), /timestamp/);
    const badLace = Uint8Array.of(...compact, 0xa3, 0x88, 0x81, 0, 0, 0x84, 1, 1, 2, 3);
    assert.throws(() => verify(badLace, false, step), /fixed Cluster/);
    assert.throws(() => verify(Uint8Array.of(...compact, ...compact), false, step), /Unexpected element/);
  }
  const padded = makeCluster(0, Array.from({ length: 10 }, () => [tiny, video]).flat());
  const grown = stripMatroskaClusterBuffer(padded, [1], { preserveOffsets: true }).output;
  assert.ok(grown.length > padded.length + 12);
  verify(grown, true, 1, padded.length);
  assert.throws(() => verify(new Uint8Array(), true, 1), /Incomplete/);
  assert.throws(() => verify(compact, false, 1, Infinity), /length/);
});

test('indexed delivery and relay verification require exact Cluster ticks even across split integers', () => {
  const block = makeSimpleBlock(1, 0, 8, 77);
  for (const width of [7, 8]) {
    for (const ticks of [0n, 2n ** 53n - 1n, 2n ** 53n, 2n ** 53n + 1n]) {
      const integer = new Uint8Array(8);
      new DataView(integer.buffer).setBigUint64(0, ticks);
      const timestamp = makeElement([0xe7], integer.subarray(8 - width));
      const input = makeElement([0x1f, 0x43, 0xb6, 0x75], Uint8Array.of(...timestamp, ...block));
      const { output } = stripMatroskaClusterBuffer(input, [1]);
      assert.deepEqual(output.slice(-timestamp.length - block.length), input.slice(-timestamp.length - block.length));
      for (const preserveOffsets of [false, true]) {
        for (const step of [1, 2, 7, input.length]) {
          const options = { keepTracks: [1], windowLength: input.length, preserveOffsets };
          const strip = new MatroskaClusterStripper([1], input.length, preserveOffsets);
          const relay = MatroskaClusterStripper.verifyWindow(options);
          const produce = () => {
            /** @type {Uint8Array[]} */
            const parts = [];
            for (let i = 0; i < input.length; i += step) strip.push(input.subarray(i, i + step), part => parts.push(part));
            strip.finish();
            assert.deepEqual(concatUint8Arrays(parts, strip.stats().retainedBytes), output);
          };
          const verify = () => {
            for (let i = 0; i < output.length; i += step) relay.push(output.subarray(i, i + step));
            relay.finish();
          };
          for (const read of [produce, verify]) {
            if (ticks > BigInt(Number.MAX_SAFE_INTEGER)) assert.throws(read, /timestamp/);
            else read();
          }
        }
      }
    }
  }
});

test('a BlockGroup has one exact duration before or after its Block, including at a relay', () => {
  const block = makeElement([0xa1], Uint8Array.of(0x82, 0xff, 0xf0, 0, 88));
  const valid = makeElement([0x9b], Uint8Array.of(0, 31, 255, 255, 255, 255, 255, 255));
  const wider = makeElement([0x9b], Uint8Array.of(32, 0, 0, 0, 0, 0, 1));
  const oversized = makeElement([0x9b], new Uint8Array(9));
  /** @param {Uint8Array[]} parts */
  const group = (...parts) => makeElement([0xa0], Uint8Array.of(...parts.flatMap(part => [...part])));
  const kept = makeCluster(42, [group(valid, block), group(block, valid)]);
  const invalid = [group(valid, block, valid), group(block, oversized), group(block, wider), group(wider, block), valid];
  for (const preserveOffsets of [true, false]) {
    const { output } = stripMatroskaClusterBuffer(kept, [2], { preserveOffsets });
    assert.deepEqual(output.slice(12), kept.slice(5));
    for (const step of [1, 3, 7, kept.length]) {
      for (const element of [undefined, ...invalid]) {
        const source = element ? makeCluster(42, [element]) : kept;
        const filtered = Uint8Array.of(...output.slice(0, 12), ...source.slice(5));
        const relay = MatroskaClusterStripper.verifyWindow({ keepTracks: [2], windowLength: source.length, preserveOffsets });
        const verify = () => {
          for (let at = 0; at < filtered.length; at += step) relay.push(filtered.subarray(at, at + step));
          relay.finish();
        };
        if (element) assert.throws(verify, /duration/);
        else verify();
        for (const tracks of [[2], [1]]) {
          const strip = new MatroskaClusterStripper(tracks, source.length, preserveOffsets);
          const produce = () => {
            /** @type {Uint8Array[]} */
            const parts = [];
            for (let at = 0; at < source.length; at += step) strip.push(source.subarray(at, at + step), part => parts.push(part));
            strip.finish();
            if (tracks[0] === 2) assert.deepEqual(concatUint8Arrays(parts, strip.stats().retainedBytes), output);
          };
          if (element) assert.throws(produce, /duration/);
          else produce();
        }
      }
    }
  }
});

test('a compact relay reserves enough bytes to encode the original finite Cluster size', () => {
  for (const width of [1, 2, 3]) {
    const marker = 2 ** (7 * width) - 1;
    for (const size of [marker - 1, marker]) {
      const finite = makeCluster(0, [makeSimpleBlock(1, 0, size - 9 - width, 77)]);
      const header = 4 + width + Number(size === marker);
      assert.equal(finite.length, header + size);
      const { output } = stripMatroskaClusterBuffer(finite, [1], { preserveOffsets: false });
      assert.equal(output.length, 12 + size);
      /** @param {number} windowLength @param {boolean} preserveOffsets @param {number} [encodedLength] */
      const verify = (windowLength, preserveOffsets, encodedLength) => {
        const relay = MatroskaClusterStripper.verifyWindow({ keepTracks: [1], windowLength, preserveOffsets, encodedLength });
        for (let at = 0; at < output.length;) {
          const end = at + (at < 32 ? 1 : 4096);
          relay.push(output.subarray(at, end));
          at = end;
        }
        relay.finish();
      };
      verify(finite.length, false, output.length);
      if (size === marker) {
        // A shorter source header could only have used an unknown size.
        // Only a sparse window can establish its end in that case.
        const live = new Uint8Array(finite.length - 1).fill(255);
        live.set(finite.subarray(0, 4));
        live[4] = 255 >>> (width - 1);
        live.set(finite.subarray(header), 4 + width);
        assert.deepEqual(stripMatroskaClusterBuffer(live, [1], { preserveOffsets: true }).output, output);
        verify(live.length, true, output.length);
        assert.throws(() => verify(live.length, false, output.length), /encoded Cluster length/);
        assert.throws(() => verify(live.length, false), /exceeded its source window/);
      }
    }
  }
});

test('a relay rejects impossible declared lengths before reading a window and checks the exact end', () => {
  const input = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0x84, 0xe7, 0x80, 0xec, 0x80);
  for (const preserveOffsets of [true, false]) {
    const { output } = stripMatroskaClusterBuffer(input, [1], { preserveOffsets });
    const maximum = preserveOffsets ? 20 : 16;
    /** @param {number} encodedLength */
    const open = encodedLength => MatroskaClusterStripper.verifyWindow({
      keepTracks: [1], windowLength: input.length, preserveOffsets, encodedLength,
    });
    for (const length of [0, 6, 7.5, NaN, Infinity, maximum + 1]) assert.throws(() => open(length), /encoded Cluster length/);
    const valid = open(output.length);
    valid.push(output.subarray(0, 3));
    valid.push(output.subarray(3));
    valid.finish();
    const short = open(output.length - 1);
    short.push(output.subarray(0, 3));
    assert.throws(() => short.push(output.subarray(3)), /exceeded its encoded length/);
    const incomplete = open(output.length);
    incomplete.push(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0xff, ...output.subarray(12)));
    assert.throws(() => incomplete.finish(), /Incomplete encoded Cluster/);
  }
});

test('indexed responses and relays charge sparse records after coalescing omitted source elements', () => {
  const tiny = makeElement([0xec], new Uint8Array());
  const video = makeSimpleBlock(1, 0, 1, 77);
  const pair = Uint8Array.of(...tiny, ...tiny, ...video);
  const body = new Uint8Array(16384 * pair.length);
  for (let at = 0; at < body.length; at += pair.length) body.set(pair, at);
  const input = makeCluster(0, [body]);
  const output = stripMatroskaClusterBuffer(input, [1], { preserveOffsets: true }).output;
  assert.equal(output.length, 16 + 16384 * (6 + video.length));
  const verifier = MatroskaClusterStripper.verifyWindow({ keepTracks: [1], windowLength: input.length, preserveOffsets: true });
  for (let offset = 0; offset < output.length; offset += 127) verifier.push(output.subarray(offset, offset + 127));
  verifier.finish();

  const more = makeCluster(0, [body, tiny]);
  assert.throws(() => stripMatroskaClusterBuffer(more, [1], { preserveOffsets: true }), /sparse gap budget/);
  assert.equal(stripMatroskaClusterBuffer(more, [1], { preserveOffsets: false }).stats.retainedBlocks, 16384);
  const extra = MatroskaClusterStripper.verifyWindow({ keepTracks: [1], windowLength: more.length, preserveOffsets: true });
  extra.push(output);
  assert.throws(() => extra.push(Uint8Array.of(0xec, 0x84, 0, 0, 0, 2)), /sparse gap budget/);
});

test('the indexed element budget counts nested fields on both sides of a retained Block only', () => {
  const tiny = makeElement([0xec], new Uint8Array());
  const block = makeElement([0xa1], Uint8Array.of(0x81, 0, 1, 0, 77));
  for (const extra of [0, 1]) {
    // One Timestamp, the group itself, one leading Void and the Block.
    const body = new Uint8Array(tiny.length + block.length + (131068 + extra) * tiny.length);
    body.set(tiny);
    body.set(block, tiny.length);
    for (let at = tiny.length + block.length; at < body.length; at += tiny.length) body.set(tiny, at);
    const input = makeCluster(0, [makeElement([0xa0], body)]);
    const sequential = stripMatroskaClusterBuffer(input, [1]).output;
    for (const preserveOffsets of [true, false]) {
      const encode = () => stripMatroskaClusterBuffer(input, [1], { preserveOffsets }).output;
      const verify = () => {
        const reader = MatroskaClusterStripper.verifyWindow({ keepTracks: [1], windowLength: input.length, preserveOffsets });
        for (let at = 0; at < sequential.length; at += 991) reader.push(sequential.subarray(at, at + 991));
        reader.finish();
      };
      if (extra) {
        assert.throws(encode, /element budget/);
        assert.throws(verify, /element budget/);
      } else {
        assert.deepEqual(encode(), sequential);
        verify();
      }
      const removed = stripMatroskaClusterBuffer(input, [2], { preserveOffsets });
      assert.equal(removed.output.length, preserveOffsets ? 22 : 16);
    }
  }
});

test('transferring generated headers cannot detach a second Cluster or another response', () => {
  const cluster = makeCluster(0, [makeSimpleBlock(1, 0, 800, 0x11)]);
  const segment = makeElement([0x18, 0x53, 0x80, 0x67], concatUint8Arrays([cluster, cluster], 2 * cluster.length));
  const expected = stripMatroskaClusterBuffer(segment, [1]);
  for (let response = 0; response < 2; response++) {
    const parser = new MatroskaClusterStripper([1]);
    /** @type {Uint8Array[]} */
    const output = [];
    let transferred = 0;
    parser.push(segment, part => {
      if (part.length === 12 && (part[0] === 0x18 || part[0] === 0x1f)) {
        assert.ok(part.buffer instanceof ArrayBuffer);
        output.push(structuredClone(part, { transfer: [part.buffer] }));
        transferred++;
      } else output.push(part);
    });
    parser.finish();
    assert.equal(transferred, 3);
    assert.deepEqual(parser.stats(), expected.stats);
    assert.deepEqual(concatUint8Arrays(output, parser.stats().retainedBytes), expected.output);
  }
});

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

test('one source chunk emits one view per contiguous run without bridging removed audio', async () => {
  const kept = Array.from({ length: 240 }, (_, index) => makeSimpleBlock(1, index, 224, 0x11));
  const removed = makeSimpleBlock(2, 120, 512, 0xf2);
  const bytes = makeCluster(0, [...kept.slice(0, 120), removed, ...kept.slice(120)]);
  const storage = new Uint8Array(bytes.length + 36).fill(0xcc);
  storage.set(bytes, 19);
  const input = storage.subarray(19, 19 + bytes.length);
  for (const sparse of [false, true]) {
    const parser = new MatroskaClusterStripper([1], bytes.length, sparse);
    /** @type {Uint8Array[]} */
    const expected = [];
    parser.push(bytes, part => expected.push(part));
    parser.finish();
    const { stream, getStats } = createMatroskaStripStream({ keepTracks: [1], windowLength: bytes.length, preserveOffsets: sparse });
    const reader = new ReadableStream({ start(controller) { controller.enqueue(input); controller.close(); } }).pipeThrough(stream).getReader();
    /** @type {Uint8Array[]} */
    const parts = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
    const spans = parts.filter(part => part.buffer === storage.buffer);
    assert.equal(spans.length, 2);
    assert.equal(spans[1].byteOffset - spans[0].byteOffset - spans[0].byteLength, removed.length);
    assert.equal(parts.length, sparse ? 4 : 3);
    assert.deepEqual(getStats(), parser.stats());
    const total = getStats().retainedBytes;
    assert.deepEqual(concatUint8Arrays(parts, total), concatUint8Arrays(expected, total));
    const body = stripMatroskaBody(new ReadableStream({
      start(controller) { controller.enqueue(input); controller.close(); },
    }), { keepTracks: [1], windowLength: bytes.length, preserveOffsets: sparse });
    const pulled = body.getReader();
    for (const part of parts) {
      const { value } = await pulled.read();
      assert.ok(value);
      assert.deepEqual(value, part);
      if (part.buffer === storage.buffer) {
        assert.equal(value.buffer, storage.buffer);
        assert.equal(value.byteOffset, part.byteOffset);
      }
    }
    assert.equal((await pulled.read()).done, true);
    const buffered = stripMatroskaClusterBuffer(input, [1], { preserveOffsets: sparse });
    assert.deepEqual(buffered.output, concatUint8Arrays(expected, total));
  }
});

test('contiguous BlockGroups and their leading metadata share one source view until a track is removed', async () => {
  const first = makeSubtitleBlockGroup(1, 1500, 'First');
  const second = makeSubtitleBlockGroup(1, 1600, 'Second');
  const removed = makeSubtitleBlockGroup(2, 1700, 'Other track');
  const video = makeSimpleBlock(3, 0, 32, 0x11);
  const cluster = makeCluster(0, [first, second, video, removed, video, first, second]);
  const input = new Uint8Array(cluster.length + 43).subarray(21, 21 + cluster.length);
  input.set(cluster);
  const before = Uint8Array.of(0xe7, 0x82, 0, 0, ...first, ...second, ...video);
  const after = Uint8Array.of(...video, ...first, ...second);
  for (const options of [{}, { windowLength: input.length, preserveOffsets: false }, { windowLength: input.length, preserveOffsets: true }]) {
    const body = stripMatroskaBody(new ReadableStream({
      start(controller) { controller.enqueue(input); controller.close(); },
    }), { ...options, keepTracks: [1, 3] });
    const reader = body.getReader();
    assert.equal((await reader.read()).value?.length, 12);
    const left = (await reader.read()).value;
    assert.ok(left);
    assert.equal(left.buffer, input.buffer);
    assert.deepEqual(left, before);
    if (options.preserveOffsets) assert.deepEqual((await reader.read()).value, Uint8Array.of(0xec, 0x84, 0, 0, 0, removed.length));
    const right = (await reader.read()).value;
    assert.ok(right);
    assert.equal(right.buffer, input.buffer);
    assert.equal(right.byteOffset, left.byteOffset + left.length + removed.length);
    assert.deepEqual(right, after);
    assert.equal((await reader.read()).done, true);
  }
});

test('unclassified metadata stays valid after a split input buffer is transferred', () => {
  const subtitle = makeSubtitleBlockGroup(1, 1500, 'Retained');
  const dropped = makeSubtitleBlockGroup(2, 45, 'Dropped');
  const cluster = makeCluster(731, [dropped, subtitle]);
  for (const sparse of [undefined, false, true]) {
    const expected = stripMatroskaClusterBuffer(cluster, [1], { preserveOffsets: sparse });
    for (let split = 1; split < cluster.length; split++) {
      const parser = new MatroskaClusterStripper([1], sparse === undefined ? undefined : cluster.length, sparse);
      /** @type {Uint8Array[]} */
      const output = [];
      const first = cluster.slice(0, split);
      parser.push(first, bytes => output.push(bytes.slice()));
      structuredClone(first, { transfer: [first.buffer] });
      parser.push(cluster.subarray(split), bytes => output.push(bytes));
      parser.finish();
      assert.deepEqual(parser.stats(), expected.stats);
      assert.deepEqual(concatUint8Arrays(output, parser.stats().retainedBytes), expected.output);
    }
  }
});

test('the 64 KiB metadata limit holds for contiguous and split BlockGroup prefixes before track selection', async () => {
  for (const track of [1, 2]) {
    const block = makeElement([0xa1], Uint8Array.of(0x80 | track, 0, 0, 0, 0x41));
    for (const extra of [0, 1]) {
      // The group and nested Void have four header bytes each.
      const prefix = makeElement([0xec], new Uint8Array(65536 - 8 + extra));
      const group = makeElement([0xa0], concatUint8Arrays([prefix, block], prefix.length + block.length));
      assert.equal(group.length - block.length, 65536 + extra);
      const bytes = makeCluster(0, [group]);
      for (const step of [8192, bytes.length]) {
        const result = windowResponse(bytes, step, false);
        if (extra) await assert.rejects(result, /probe budget/);
        else assert.equal((await result).length, 16 + (track === 1 ? group.length : 0));
      }
    }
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

test('sparse Clusters preserve gap lengths across split headers, groups and original Voids', async () => {
  const video = makeSimpleBlock(1, 0, 256, 0x11);
  const audio = makeSimpleBlock(2, 0, 513, 0x22);
  const subtitle = makeSubtitleBlockGroup(3, 1000, 'Caption between two gaps');
  const dropped = makeSubtitleBlockGroup(4, 1000, 'Alternate subtitle');
  const padding = makeElement([0xec], Uint8Array.of(0xff, 0xff, 0xff, 0xff));
  const bytes = makeCluster(0, [video, padding, audio, dropped, subtitle, audio], { withCrcAndPrevSize: true });
  const gap = (/** @type {number} */ size) => Uint8Array.of(0xec, 0x84, 0, 0, size >>> 8, size);
  const parts = [Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 1, 255, 255, 255, 255, 255, 255, 255),
    gap(14), Uint8Array.of(0xe7, 0x82, 0, 0), video, gap(padding.length + audio.length + dropped.length), subtitle, gap(audio.length)];
  const expected = concatUint8Arrays(parts, parts.reduce((n, p) => n + p.length, 0));
  for (const step of [1, 7, 83, bytes.length]) {
    const { stream, getStats } = createMatroskaStripStream({ keepTracks: [1, 3], windowLength: bytes.length, preserveOffsets: true });
    const source = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += step) controller.enqueue(bytes.subarray(i, i + step));
        controller.close();
      },
    });
    assert.deepEqual(new Uint8Array(await new Response(source.pipeThrough(stream)).arrayBuffer()), expected);
    assert.equal(getStats().retainedBytes, expected.length);
    assert.equal(getStats().strippedBlocks, 3);
  }
  for (const invalid of [bytes.subarray(0, -1), makeCluster(0, [Uint8Array.of(0xa3)]),
    makeCluster(0, [Uint8Array.of(0xa3, 0x81, 0x40)]), makeCluster(0, [Uint8Array.of(0xa3, 0x89, 0x81)]),
    makeCluster(0, [Uint8Array.of(0xec, 0xff)]), concatUint8Arrays([bytes, bytes], bytes.length * 2)]) {
    assert.throws(() => stripMatroskaClusterBuffer(invalid, [1], { preserveOffsets: true }), /Cluster/);
  }
});

test('a sparse window bounds an unknown-size Cluster only at complete element boundaries', async () => {
  const video = makeSimpleBlock(1, 0, 32, 0x11);
  // Segment IDs inside a frame must never terminate a Cluster.
  video.set([0x1f, 0x43, 0xb6, 0x75, 0x1c, 0x53, 0xbb, 0x6b], 8);
  const other = makeSimpleBlock(2, 0, 16, 0x22);
  const finite = makeCluster(0, [video, other]);
  const expected = stripMatroskaClusterBuffer(finite, [1], { preserveOffsets: true }).output;
  for (const width of [1, 2, 3, 8]) {
    const header = new Uint8Array(4 + width).fill(255);
    header.set(finite.subarray(0, 4));
    header[4] = 255 >>> (width - 1);
    const bytes = concatUint8Arrays([header, finite.subarray(5)], header.length + finite.length - 5);
    for (const step of [1, 5, bytes.length]) {
      const { stream, getStats } = createMatroskaStripStream({ keepTracks: [1], windowLength: bytes.length, preserveOffsets: true });
      const source = new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += step) controller.enqueue(bytes.subarray(i, i + step));
          controller.close();
        },
      });
      assert.deepEqual(new Uint8Array(await new Response(source.pipeThrough(stream)).arrayBuffer()), expected);
      assert.equal(getStats().rawBytes, bytes.length);
      assert.equal(getStats().strippedBlocks, 1);
    }
    for (const sibling of [finite, makeElement([0x1c, 0x53, 0xbb, 0x6b], Uint8Array.of(0)),
      makeElement([0x12, 0x54, 0xc3, 0x67], Uint8Array.of(0)), Uint8Array.of(0xa3, 0x84, 0x40, 1, 0, 0)]) {
      const extra = concatUint8Arrays([bytes, sibling], bytes.length + sibling.length);
      assert.throws(() => stripMatroskaClusterBuffer(extra, [1], { preserveOffsets: true }), /Cluster/);
    }
    assert.throws(() => stripMatroskaClusterBuffer(bytes.subarray(0, -1), [1], { preserveOffsets: true }), /Cluster/);
  }
});

/** @param {Uint8Array} bytes @param {number} step @param {boolean} preserveOffsets */
async function windowResponse(bytes, step, preserveOffsets) {
  const { stream } = createMatroskaStripStream({ keepTracks: [1], windowLength: bytes.length, preserveOffsets });
  let at = 0;
  const source = new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) controller.close();
      else { controller.enqueue(bytes.subarray(at, at + step)); at += step; }
    },
  });
  return new Uint8Array(await new Response(source.pipeThrough(stream)).arrayBuffer());
}

test('indexed buffers keep a timestamp for audio-only Clusters omitted from sequential output', async () => {
  const other = makeSimpleBlock(2, 0, 68, 0x22);
  const bytes = makeCluster(417, [other]);
  const shell = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 1, 255, 255, 255, 255, 255, 255, 255, 0xe7, 0x82, 1, 0xa1);
  for (const sparse of [false, true]) {
    const expected = sparse ? Uint8Array.of(...shell, 0xec, 0x84, 0, 0, 0, other.length) : shell;
    const { output, stats } = stripMatroskaClusterBuffer(bytes, [1], { preserveOffsets: sparse });
    assert.deepEqual(output, expected);
    assert.equal(stats.clustersEmitted, 1);
    assert.equal(stats.strippedBlocks, 1);
    assert.equal(stats.retainedBytes, expected.length);
    for (const step of [1, 7, bytes.length]) assert.deepEqual(await windowResponse(bytes, step, sparse), output);
    const unknown = bytes.slice();
    unknown[4] = 0xff;
    if (sparse) assert.deepEqual(stripMatroskaClusterBuffer(unknown, [1], { preserveOffsets: true }).output, expected);
    else assert.throws(() => stripMatroskaClusterBuffer(unknown, [1], { preserveOffsets: false }), /Cluster/);
  }
  const sequential = stripMatroskaClusterBuffer(bytes, [1]);
  assert.equal(sequential.output.length, 0);
  assert.equal(sequential.stats.clustersEmitted, 0);
  assert.equal(sequential.stats.strippedBytes, bytes.length);
});

test('both layouts reject malformed or ambiguous Clusters even when the broken block is removed', async () => {
  const video = makeSimpleBlock(1, 0, 12, 0x11);
  const cluster = makeCluster(0, [video]);
  const block = makeElement([0xa1], Uint8Array.of(0x82, 0, 0, 0, 66));
  const selected = makeElement([0xa1], Uint8Array.of(0x81, 0, 0, 0, 42));
  const group = (/** @type {Uint8Array} */ content) => makeElement([0xa0], content);
  const misplaced = [video, group(block), makeElement([0xe7], Uint8Array.of(0)),
    makeElement([0xa2], Uint8Array.of(1)), makeElement([0xaf], Uint8Array.of(2))];
  const invalid = [
    cluster.subarray(0, -1), concatUint8Arrays([cluster, cluster], cluster.length * 2),
    makeElement([0x1f, 0x43, 0xb6, 0x75], video),
    ...[block, selected, makeElement([0xa2], Uint8Array.of(1)), makeElement([0xaf], Uint8Array.of(2)),
      ...misplaced.flatMap(child => [block, selected].flatMap(frame =>
        [group(Uint8Array.of(...frame, ...child)), group(Uint8Array.of(...child, ...frame))])),
      Uint8Array.of(0xa3), Uint8Array.of(0xa3, 0x84, 0x80, 0, 0, 0), Uint8Array.of(0xa3, 0x88, 0x82),
      Uint8Array.of(0xa3, 0x84, 0x82, 0, 0, 0), group(makeElement([0xa1], Uint8Array.of(0x81, 0, 0, 0))),
      makeElement([0xe7], Uint8Array.of(0)), makeElement([0x1c, 0x53, 0xbb, 0x6b], Uint8Array.of(0)),
      group(new Uint8Array()), group(block.subarray(0, -1)), group(concatUint8Arrays([block, block], 2 * block.length)),
      group(makeElement([0xa1], Uint8Array.of(0x82, 0))), group(Uint8Array.of(...block, 0x9b, 0x84, 0)),
      group(makeElement([0xec], new Uint8Array(12)))].map(child => makeCluster(0, [video, child])),
  ];
  for (const bytes of invalid) for (const sparse of [false, true]) {
    assert.throws(() => stripMatroskaClusterBuffer(bytes, [1], { preserveOffsets: sparse }), /Cluster/);
    for (const step of [1, bytes.length]) await assert.rejects(windowResponse(bytes, step, sparse), /Cluster/);
  }
  const unknown = cluster.slice();
  unknown[4] = 0xff;
  await assert.rejects(windowResponse(unknown, 1, false), /Cluster/);
  assert.deepEqual(await windowResponse(unknown, 1, true), await windowResponse(cluster, 1, true));
});

test('BlockGroup frames stream without copying and retain trailing metadata only with their selected track', async () => {
  const prefix = makeElement([0xec], new Uint8Array(361).fill(3));
  const suffix = makeElement([0x9b], Uint8Array.of(1));
  const group = (/** @type {number} */ track) => {
    const body = new Uint8Array(131072).fill(0xa1);
    body.set([0x40, track, 0, 0, 0]);
    const block = makeElement([0xa1], body);
    return makeElement([0xa0], concatUint8Arrays([prefix, block, suffix], prefix.length + block.length + suffix.length));
  };
  const selected = group(1), other = group(2);
  const bytes = makeCluster(0, [other, selected]);
  for (const sparse of [true, false]) {
    const parser = new MatroskaClusterStripper([1], bytes.length, sparse);
    /** @type {Uint8Array[]} */
    const slices = [];
    parser.push(bytes, part => slices.push(part));
    parser.finish();
    assert.ok(slices.some(part => part.length > 130000 && part.buffer === bytes.buffer));
    assert.equal(parser.stats().strippedBytes, other.length);
    const expected = concatUint8Arrays(slices, parser.stats().retainedBytes);
    assert.deepEqual(expected.slice(-selected.length), selected);
    assert.equal(expected.length, 12 + 4 + selected.length + (sparse ? 6 : 0));
    assert.deepEqual(await windowResponse(bytes, 47, sparse), expected);
  }
});

test('Xiph, fixed and EBML laces span chunks without rewriting selected frame bytes', async () => {
  const laces = [
    Uint8Array.of(2, 2, 255, 0, 3, ...new Uint8Array(259)),
    Uint8Array.of(4, 2, 1, 2, 3, 4, 5, 6),
    Uint8Array.of(6, 3, 0x84, 0xbd, 0xc0, ...new Uint8Array(10)),
    // Two equal frames followed by a third. The zero delta uses eight octets.
    Uint8Array.of(6, 2, 0x81, 1, 0x7f, 255, 255, 255, 255, 255, 255, 4, 5, 6),
  ];
  for (const lace of laces) {
    const simple = makeElement([0xa3], Uint8Array.of(0x81, 0, 0, ...lace));
    const group = makeElement([0xa0], makeElement([0xa1], Uint8Array.of(0x81, 0, 0, ...lace)));
    const cluster = makeCluster(0, [simple, group]);
    for (const step of [1, 5, cluster.length]) for (const sparse of [false, true]) {
      const result = await windowResponse(cluster, step, sparse);
      assert.deepEqual(result.slice(16), Uint8Array.of(...simple, ...group));
    }
  }
});

test('block flags remain valid through selection, fragmented headers and relay verification', async () => {
  for (const grouped of [false, true]) {
    const frame = (/** @type {number} */ flags) => {
      const body = Uint8Array.of(0x40, 1, 0, 0, flags, 19);
      return grouped ? makeElement([0xa0], makeElement([0xa1], body)) : makeElement([0xa3], body);
    };
    const invisible = frame(grouped ? 8 : 0x89);
    const source = makeCluster(0, [invisible]);
    for (const preserveOffsets of [false, true]) {
      const output = await windowResponse(source, 1, preserveOffsets);
      assert.deepEqual(output.slice(-invisible.length), invisible);
      for (const flag of grouped ? [0x10, 0x20, 0x40, 0x80] : [0x10, 0x20, 0x40]) {
        const invalid = makeCluster(0, [frame(flag)]);
        for (const tracks of [[1], [2]]) {
          assert.throws(() => stripMatroskaClusterBuffer(invalid, tracks), /Reserved Cluster block flags/);
          assert.throws(() => stripMatroskaClusterBuffer(invalid, tracks, { preserveOffsets }), /Reserved Cluster block flags/);
        }
        await assert.rejects(windowResponse(invalid, 1, preserveOffsets), /Reserved Cluster block flags/);
        const damaged = output.slice();
        damaged[damaged.length - 2] = flag;
        const verifier = MatroskaClusterStripper.verifyWindow({ keepTracks: [1], windowLength: source.length, preserveOffsets });
        assert.throws(() => {
          for (const byte of damaged) verifier.push(Uint8Array.of(byte));
          verifier.finish();
        }, /Reserved Cluster block flags/);
      }
    }
  }
});

test('both layouts reject malformed frame sizes even in unselected block groups', async () => {
  const broken = [[4, 0, 1], [4, 2, 1, 2, 3, 4], [2, 1, 0, 1, 2], [2, 1, 255, 255], [2, 1, 2, 1, 2],
    [6, 1, 0, 1, 2], [6, 1, 0x10, 0, 1], [6, 2, 0x81, 0xbe, 1, 2, 3], [6, 2, 0x81, 0xc2, 1, 2, 3]];
  for (const lace of broken) for (const track of [1, 2]) {
    const data = Uint8Array.of(0x80 | track, 0, 0, ...lace);
    for (const block of [makeElement([0xa3], data), makeElement([0xa0], makeElement([0xa1], data))]) {
      const bytes = makeCluster(0, [block, makeSimpleBlock(1, 1, 12, 1)]);
      for (const step of [1, bytes.length]) for (const sparse of [false, true]) {
        await assert.rejects(windowResponse(bytes, step, sparse), /Cluster/);
      }
    }
  }
});

test('all stripper entry points validate the full track selection before reading frames', () => {
  assert.throws(() => new MatroskaClusterStripper([]), /keepTracks/);
  const bytes = makeCluster(0, [makeSimpleBlock(1, 0, 12, 1)]);
  for (const keepTracks of [[1, 0], [1, NaN], [1, 1.5], [1, 0x100000000], Array(256).fill(1)]) {
    assert.throws(() => new MatroskaClusterStripper(keepTracks), /track/);
    assert.throws(() => createMatroskaStripStream({ keepTracks }), /track/);
    assert.throws(() => stripMatroskaClusterBuffer(bytes, keepTracks), /track/);
  }
  assert.throws(() => Reflect.construct(MatroskaClusterStripper, [[1, '2']]), /track/);
  let visited = 0;
  function* tooMany() { while (visited < 1000) yield ++visited; }
  assert.throws(() => new MatroskaClusterStripper(tooMany()), /track/);
  assert.equal(visited, 256);
  const valid = stripMatroskaClusterBuffer(bytes, new Set([1, 0xffffffff]));
  assert.deepEqual(stripMatroskaClusterBuffer(bytes, new Uint32Array(255).fill(1)), valid);
});

test('out-of-range track VINTs cannot silently drop a SimpleBlock or BlockGroup', async () => {
  for (const track of [[0x80], [9, 0, 0, 0, 0], [1, 0, 0, 1, 0, 0, 0, 1]]) {
    const data = Uint8Array.of(...track, 0, 0, 0, 0x61);
    for (const block of [makeElement([0xa3], data), makeElement([0xa0], makeElement([0xa1], data))]) {
      const bytes = makeCluster(0, [block, makeSimpleBlock(1, 1, 12, 1)]);
      assert.throws(() => stripMatroskaClusterBuffer(bytes, [1]), /Cluster block header/);
      for (const step of [1, bytes.length]) for (const sparse of [false, true]) {
        await assert.rejects(windowResponse(bytes, step, sparse), /Cluster block header/);
      }
    }
  }
});
