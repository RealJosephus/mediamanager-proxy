// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';
import { makeElement, makeSimpleBlock, makeCluster } from './cluster-window.mjs';
import { MatroskaClusterStripper, concatUint8Arrays, stripMatroskaClusterBuffer,
  createProxyFetchHandler, buildSignedProxyUrl } from '../src/index.mjs';

const segment = [0x18, 0x53, 0x80, 0x67];
const cluster = makeCluster(0, [makeSimpleBlock(1, 0, 7, 0xaa)]);
const unknownCluster = cluster.slice();
unknownCluster[4] = 0xff;

/** @param {...Uint8Array} parts */
function join(...parts) {
  return concatUint8Arrays(parts, parts.reduce((total, part) => total + part.length, 0));
}

/** @param {Uint8Array} bytes @param {number} step */
function read(bytes, step) {
  const parser = new MatroskaClusterStripper([1]);
  /** @type {Uint8Array[]} */
  const output = [];
  for (let i = 0; i < bytes.length; i += step) parser.push(bytes.subarray(i, i + step), part => output.push(part));
  parser.finish();
  return { output: join(...output), stats: parser.stats() };
}

test('finite Segment bounds survive split headers and unknown-length Clusters', () => {
  const header = makeElement([0x1a, 0x45, 0xdf, 0xa3], Uint8Array.of(0x42, 0x86, 0x81, 1));
  const two = makeElement(segment, join(unknownCluster, cluster));
  const one = makeElement(segment, unknownCluster);
  const live = join(Uint8Array.of(...segment, 0xff), cluster);
  const tooSmall = Uint8Array.of(...segment, 0x80 + cluster.length - 1);
  const endsInHeader = Uint8Array.of(...segment, 0x83);
  const huge = Uint8Array.of(...segment, 1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe);
  for (const step of [1, 7, 1024]) {
    assert.equal(read(join(header, one, header, two, live), step).stats.clustersEmitted, 4);
    assert.deepEqual(read(one, step), read(live, step));
    assert.deepEqual(read(join(unknownCluster, cluster), step).output, read(join(cluster, cluster), step).output);
    for (const broken of [
      two.subarray(0, -cluster.length), join(tooSmall, cluster), join(tooSmall, unknownCluster),
      join(endsInHeader, unknownCluster), join(one, cluster), makeElement(segment, live),
      makeElement(segment, join(header, cluster)), join(huge, cluster),
    ]) assert.throws(() => read(broken, step), /Segment/);
    const noTimestamp = makeElement([0x1f, 0x43, 0xb6, 0x75], makeSimpleBlock(1, 0, 5, 0xcc));
    assert.throws(() => read(makeElement(segment, noTimestamp), step), /timestamp/);
  }
});

test('sequential output discards obsolete offsets but preserves attachments and nested checksums', () => {
  const crc = makeElement([0xbf], Uint8Array.of(4, 3, 2, 1));
  const seek = makeElement([0x11, 0x4d, 0x9b, 0x74], Uint8Array.of(0x53, 0xab));
  const cues = makeElement([0x1c, 0x53, 0xbb, 0x6b], Uint8Array.of(0xbb, 0x80));
  const files = makeElement([0x19, 0x41, 0xa4, 0x69], join(crc, seek, cues));
  const source = makeElement(segment, join(crc, seek, cluster, cues, files));
  const expected = stripMatroskaClusterBuffer(makeElement(segment, join(cluster, files)), [1]).output;
  for (const step of [1, 7, 1024]) {
    const { output, stats } = read(source, step);
    assert.deepEqual(output, expected);
    assert.deepEqual(output.slice(-files.length), files);
    assert.equal(stats.strippedBytes, crc.length + seek.length + cues.length);
    assert.equal(stats.retainedBytes, output.length);
  }
});

test('a chunked signed stream ending between Clusters fails even without an HTTP length', async () => {
  const secret = 'segment-validation-signing-key';
  const address = await buildSignedProxyUrl({ proxyBaseUrl: 'https://proxy.example',
    upstreamUrl: 'https://media.example/video', signingSecret: secret, keepTracks: [1] });
  const handle = createProxyFetchHandler();
  const full = makeElement(segment, join(cluster, cluster));
  const truncated = full.slice(0, -cluster.length);
  for (const bytes of [full, truncated]) {
    const env = {
      PROXY_SIGNING_SECRET: secret,
      upstreamFetch: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(bytes.slice(0, 4)); controller.enqueue(bytes.slice(4)); controller.close(); },
      })),
    };
    const transformed = await handle(new Request(address), env);
    assert.equal(transformed.status, 200);
    if (bytes === truncated) await assert.rejects(transformed.arrayBuffer(), /Incomplete Matroska Segment/);
    else assert.deepEqual(new Uint8Array(await transformed.arrayBuffer()), read(full, 1).output);
    const raw = await handle(new Request(address + '&strip=0'), env);
    assert.deepEqual(new Uint8Array(await raw.arrayBuffer()), bytes);
  }
});
