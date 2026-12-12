// @ts-check

import { MatroskaClusterStripper, concatUint8Arrays } from '../src/ebml-strip.mjs';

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
export function makeElement(idBytes, payload) {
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
export function makeSimpleBlock(trackNumber, timecode, payloadBytes, fillByte) {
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
export function makeSubtitleBlockGroup(trackNumber, durationMs, text) {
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
export function makeCluster(timestampMs, children, opts = {}) {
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

export function bluRayWindow() {
  const blocks = [];
  // 32 video blocks (64 KiB each = 2 MiB) + 64 primary audio blocks (4 KiB = 256 KiB) + 32 TrueHD blocks (64 KiB = 2 MiB)
  for (let i = 0; i < 32; i++) {
    blocks.push(makeSimpleBlock(1, i * 40, 65536, 0xaa));
    blocks.push(makeSimpleBlock(2, i * 40, 4096, 0xbb));
    blocks.push(makeSimpleBlock(2, i * 40 + 20, 4096, 0xbb));
    blocks.push(makeSimpleBlock(3, i * 40, 65536, 0xcc));
  }
  return makeCluster(4000, blocks, { withCrcAndPrevSize: true });
}

/**
 * @param {Uint8Array} windowBuf
 * @param {boolean} [preserveOffsets]
 */
export function runWindow(windowBuf, preserveOffsets = false) {
  const stripper = new MatroskaClusterStripper([1, 2], preserveOffsets ? windowBuf.byteLength : undefined);
  let emitted = 0;
  for (let offset = 0; offset < windowBuf.byteLength; offset += 64 * 1024) {
    stripper.push(windowBuf.subarray(offset, offset + 64 * 1024), chunk => { emitted += chunk.byteLength; });
  }
  stripper.finish();
  return { ...stripper.stats(), emitted };
}
