// @ts-check

import { trackNumber } from './track-selection.mjs';

export const ID_SEGMENT = 0x18538067;
export const ID_CLUSTER = 0x1f43b675;
const ID_EBML = 0x1a45dfa3;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CUES = 0x1c53bb6b;
const ID_ATTACHMENTS = 0x1941a469;
const ID_CHAPTERS = 0x1043a770;
const ID_TAGS = 0x1254c367;

export const ID_CLUSTER_TIMESTAMP = 0xe7;
export const ID_CLUSTER_SILENT_TRACKS = 0x5854;
export const ID_CLUSTER_POSITION = 0xa7;
export const ID_CLUSTER_PREV_SIZE = 0xab;
const ID_SIMPLE_BLOCK = 0xa3;
export const ID_BLOCK_GROUP = 0xa0;
export const ID_BLOCK = 0xa1;
export const ID_BLOCK_DURATION = 0x9b;
export const ID_BLOCK_VIRTUAL = 0xa2;
export const ID_ENCRYPTED_BLOCK = 0xaf;
export const ID_CRC32 = 0xbf;
export const ID_VOID = 0xec;
export const CLUSTER_CHILDREN = new Set([ID_CLUSTER_TIMESTAMP, ID_CLUSTER_SILENT_TRACKS, ID_CLUSTER_POSITION,
  ID_CLUSTER_PREV_SIZE, ID_SIMPLE_BLOCK, ID_BLOCK_GROUP]);

// A stream consumer can transfer the buffer of an emitted header.
export const segmentHeader = () => new Uint8Array([
  0x18, 0x53, 0x80, 0x67,
  0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
]);

export const clusterHeader = () => new Uint8Array([
  0x1f, 0x43, 0xb6, 0x75,
  0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
]);

export const TOP_LEVEL_4BYTE_IDS = new Set([
  ID_EBML, ID_SEGMENT, ID_CLUSTER, ID_SEEK_HEAD, ID_INFO, ID_TRACKS, ID_CUES, ID_ATTACHMENTS, ID_CHAPTERS, ID_TAGS,
]);

// Streaming output changes byte offsets and checksums. Raw ranges still
// carry the original index, including any per-track cue positions.
export const STALE_SEGMENT_FIELDS = new Set([ID_SEEK_HEAD, ID_CUES, ID_CRC32]);

const maxSparseGaps = 16384;

/** Four Cluster ID bytes, a size VINT and at least a two-byte Timestamp.
 * @param {number} length */
export function validWindowLength(length) {
  return Number.isSafeInteger(length) && length >= 7 && length <= 128 * 1024 * 1024;
}

/** Indexed windows must fit the decoder's validation and offset tables.
 * Charge the transmitted representation, not the media being removed. */
export class WindowBudget {
  #elements = 0;
  #gaps = 0;

  elements(count = 1) {
    this.#elements += count;
    if (this.#elements > 131072) throw Error('Filtered Cluster exceeded the element budget.');
  }

  gap() {
    if (++this.#gaps > maxSparseGaps) throw Error('Filtered Cluster exceeded the sparse gap budget.');
    this.elements();
  }
}

/** Reconstruct the source extent of an already filtered Cluster. The relay
 * knows the original window length, but only the decoder has the original
 * 5–12 byte Cluster header. Never infer its width from the replacement. */
export class WindowCoverage {
  #remaining;
  #minHeader = 5;
  #sparse;
  #started = false;
  #gapBytes = 0;
  #gap = 0;

  /** @param {number} sourceLength @param {boolean} sparse @param {number} [encodedLength] */
  constructor(sourceLength, sparse, encodedLength) {
    if (!validWindowLength(sourceLength)) throw Error('Invalid Cluster length.');
    // Compact windows require a finite source. An all-ones size is the
    // unknown-length marker, so its payload needs another VINT byte. Sparse
    // windows also support unknown lengths with any size field width.
    if (!sparse) {
      while (sourceLength - this.#minHeader >= 2 ** (7 * (this.#minHeader - 4)) - 1) this.#minHeader++;
    }
    // A replacement header occupies up to twelve bytes. Each offset record
    // can add at most four bytes and never replaces the Timestamp.
    const payload = sourceLength - this.#minHeader;
    const gaps = sparse ? Math.min(maxSparseGaps, Math.floor((payload - 2) / 2)) : 0;
    if (encodedLength !== undefined && (!Number.isSafeInteger(encodedLength) || encodedLength < 7
      || encodedLength > 12 + payload + gaps * 4)) {
      throw Error('Invalid encoded Cluster length.');
    }
    this.#remaining = sourceLength;
    this.#sparse = sparse;
  }

  /** Count only direct children. A retained BlockGroup includes its own
   * metadata and nested Voids in its declared size.
   * @param {number} id @param {number} start @param {number} length @param {number} end */
  element(id, start, length, end) {
    if (!this.#started) {
      if (id !== ID_CLUSTER || end !== Infinity) throw Error('Expected an unknown-size Cluster.');
      this.#started = true;
      return;
    }
    if (TOP_LEVEL_4BYTE_IDS.has(id) || id === ID_CLUSTER_PREV_SIZE || id === ID_CLUSTER_POSITION || id === ID_CRC32) {
      throw Error('Unexpected element in filtered Cluster.');
    }
    if (id === ID_VOID) {
      if (!this.#sparse || length !== 2 || end !== start + 6) throw Error('Invalid sparse Cluster gap.');
      this.#gapBytes = 4;
      this.#gap = 0;
    } else this.#advance(end - start);
  }

  /** @param {number} length */
  #advance(length) {
    this.#remaining -= length;
    if (this.#remaining < this.#minHeader) throw Error('Filtered Cluster exceeded its source window.');
  }

  /** @param {Uint8Array} bytes @param {number} offset @param {number} end */
  payload(bytes, offset, end) {
    if (!this.#gapBytes) return;
    while (offset < end) {
      this.#gap = this.#gap * 256 + bytes[offset++];
      this.#gapBytes--;
      if (!this.#gapBytes) {
        if (this.#gap < 2) throw Error('Invalid sparse Cluster gap.');
        this.#advance(this.#gap);
      }
    }
  }

  finish() {
    if (!this.#started || this.#gapBytes || this.#sparse && this.#remaining > 12) {
      throw Error('Incomplete filtered Cluster window.');
    }
  }
}

export class SegmentBounds {
  end = Infinity;

  /** @param {number} id @param {number} start @param {number} payload @param {number} end */
  accept(id, start, payload, end) {
    if (end !== Infinity && !Number.isSafeInteger(end)) throw Error('Invalid Matroska Segment offset.');
    if (start >= this.end) {
      if (id !== ID_SEGMENT && id !== ID_EBML && id !== ID_VOID) throw Error('Element outside Matroska Segment.');
    } else if (this.end !== Infinity) {
      // Only a Cluster may inherit the end of its containing Segment.
      if (id === ID_SEGMENT || id === ID_EBML || payload > this.end
        || end > this.end && !(id === ID_CLUSTER && end === Infinity)) {
        throw Error('Invalid Matroska Segment boundary.');
      }
    }
    if (id === ID_SEGMENT) this.end = end;
  }
}

/**
 * @param {number} firstByte
 * @returns {number}
 */
export function vintWidth(firstByte) {
  if (firstByte <= 0 || firstByte > 0xff) return 0;
  return Math.clz32(firstByte) - 23;
}

/**
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} available
 * @param {number} maxWidth
 * @returns {{ id: number, width: number } | null}
 */
function tryReadEbmlId(buf, offset, available, maxWidth = 4) {
  if (available < 1) return null;
  const first = buf[offset];
  const width = vintWidth(first);
  if (width === 0 || width > maxWidth) {
    throw new Error(`Invalid EBML element ID leading byte 0x${first.toString(16)} at header boundary.`);
  }
  if (available < width) return null;
  let id = 0;
  for (let i = 0; i < width; i++) id = id * 256 + buf[offset + i];
  return { id, width };
}

/**
 * @param {Uint8Array} buf
 * @param {number} offset
 * @param {number} available
 * @param {boolean} allowUnknown
 * @param {number} maxWidth
 * @returns {{ value: number, width: number, unknown: boolean } | null}
 */
function tryReadVintValue(buf, offset, available, allowUnknown, maxWidth = 8) {
  if (available < 1) return null;
  const first = buf[offset];
  const width = vintWidth(first);
  if (width === 0 || width > maxWidth) {
    throw new Error(`Invalid EBML VINT leading byte 0x${first.toString(16)}.`);
  }
  if (available < width) return null;
  const mask = (1 << (8 - width)) - 1;
  let big = BigInt(first & mask);
  let allOnes = (first & mask) === mask;
  for (let i = 1; i < width; i++) {
    const b = buf[offset + i];
    big = (big << 8n) | BigInt(b);
    if (b !== 0xff) allOnes = false;
  }
  if (allowUnknown && allOnes) {
    return { value: Number.POSITIVE_INFINITY, width, unknown: true };
  }
  return { value: Number(big), width, unknown: false };
}

/** @param {Uint8Array} bytes @param {number} at
 * @param {number} position @param {boolean} inGroup @param {boolean} inCluster @param {boolean} indexed */
export function readElementHeader(bytes, at, position, inGroup, inCluster, indexed) {
  const available = bytes.length - at;
  const id = tryReadEbmlId(bytes, at, available);
  if (!id) return;
  const size = tryReadVintValue(bytes, at + id.width, available - id.width, true);
  if (!size) return;
  let length = id.width + size.width;
  const end = position + length + size.value;
  let track;
  if (id.id === ID_BLOCK_DURATION && !inGroup) throw Error('Misplaced Block duration.');
  if (inCluster && !inGroup && id.id === ID_CLUSTER_TIMESTAMP || inGroup && id.id === ID_BLOCK_DURATION) {
    const field = inGroup ? 'Block duration' : 'Cluster timestamp';
    if (size.value > 8) throw Error('Invalid ' + field + '.');
    // Indexed readers need exact timestamps and display intervals. Keep
    // wide values with the header even on a fragmented relay.
    if (indexed && size.value > 6) {
      if (available < length + size.value) return;
      let ticks = 0;
      while (position + length < end) ticks = ticks * 256 + bytes[at + length++];
      if (!Number.isSafeInteger(ticks)) throw Error('Invalid indexed ' + field + '.');
    }
  } else if (inGroup ? id.id === ID_BLOCK : inCluster && id.id === ID_SIMPLE_BLOCK) {
    const number = tryReadVintValue(bytes, at + length, available - length, false);
    if (!number) return;
    track = number.value;
    length += number.width + 3;
    // A wider value cannot be selected by the decoder or the window API.
    // Reject it before classifying a block as disposable.
    if (!trackNumber(track) || position + length >= end) throw Error('Invalid Cluster block header.');
    if (available < length) return;
    // RFC 9559 sections 10.1 and 10.2. Only a SimpleBlock has a keyframe
    // bit. Invisible frames are still needed to maintain decoder state.
    const flags = bytes[at + length - 1];
    if (flags & (inGroup ? 0xf0 : 0x70)) throw Error('Reserved Cluster block flags.');
  }
  return { id: id.id, end, length, track };
}

/** Emit one view per contiguous span of a source chunk. Generated headers,
 * offsets and partial headers from scratch storage separate those spans.
 * @param {Uint8Array} chunk
 * @param {(slice: Uint8Array) => void} emit */
export function sourceSpans(chunk, emit) {
  let start = 0, end = 0;
  const flush = () => { if (end > start) emit(chunk.subarray(start, end)); };
  return {
    /** @param {Uint8Array} slice */
    append(slice) {
      if (slice.buffer !== chunk.buffer) {
        flush();
        start = end = 0;
        emit(slice);
        return;
      }
      const offset = slice.byteOffset - chunk.byteOffset;
      if (offset !== end) { flush(); start = offset; }
      end = offset + slice.byteLength;
    },
    flush,
  };
}

/**
 * @param {readonly Uint8Array[]} parts
 * @param {number} totalLength
 * @returns {Uint8Array}
 */
export function concatUint8Arrays(parts, totalLength) {
  const out = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

// Only headers and metadata that precede a track decision may span input
// chunks in memory. An undecidable window must fall back to the original file.
const prefixLimit = 64 * 1024;
export class Prefix {
  /** @type {Uint8Array | undefined} */
  #first;
  /** @type {Uint8Array | undefined} */
  #owned;
  length = 0;

  #view() {
    if (this.#first) return new Uint8Array(this.#first.buffer, this.#first.byteOffset, this.length);
    return this.#owned?.subarray(0, this.length) ?? new Uint8Array(0);
  }

  /** @param {number} capacity */
  #reserve(capacity) {
    if (this.#owned && this.#owned.length >= capacity) return this.#owned;
    const bytes = new Uint8Array(Math.min(prefixLimit, Math.max(capacity, 64, 2 * this.length)));
    bytes.set(this.#view());
    this.#first = undefined;
    return this.#owned = bytes;
  }

  /** @param {Uint8Array} part */
  append(part) {
    const end = this.length + part.length;
    if (end > prefixLimit) throw Error('Matroska Cluster metadata exceeds the track probe budget.');
    // Keep an uninterrupted run in this push as a single view. A discarded
    // field between retained fields (or a split header) breaks the run.
    if (!this.length) this.#first = part;
    else if (!this.#first || this.#first.buffer !== part.buffer || this.#first.byteOffset + this.length !== part.byteOffset) {
      this.#reserve(end).set(part, this.length);
    }
    this.length = end;
  }

  // Never hold a storage chunk while waiting for the next track header.
  persist() { if (this.#first) this.#reserve(this.length); }

  take() {
    const bytes = this.#view();
    this.clear();
    return bytes;
  }
  clear() { this.length = 0; this.#first = this.#owned = undefined; }
}

// RFC 9559 section 10.3. Only the lace header needs inspection. In particular,
// an Xiph size can cross arbitrarily many chunks, so do not buffer the table.
export class BlockLace {
  #mode;
  #remaining;
  #sizes = -1;
  #previous = 0;
  #size = 0;
  #continuation = 0;
  #vint = 0n;

  /** @param {number} mode @param {number} length */
  constructor(mode, length) {
    this.#mode = mode;
    this.#remaining = length;
  }

  /** @param {Uint8Array} bytes @param {number} start @param {number} end */
  read(bytes, start, end) {
    while (start < end) {
      const byte = bytes[start++];
      this.#remaining--;
      if (this.#sizes < 0) {
        this.#sizes = byte;
        if (!byte || this.#remaining <= byte) throw Error('Invalid Cluster lace count.');
        if (this.#mode === 2) {
          if (this.#remaining % (byte + 1)) throw Error('Unequal fixed Cluster frames.');
          return true;
        }
        continue;
      }
      if (this.#remaining < this.#sizes + 1) throw Error('Incomplete Cluster lace.');
      if (this.#mode === 1) {
        this.#size += byte;
        if (byte === 255) continue;
      } else {
        if (!this.#continuation) {
          const width = vintWidth(byte);
          if (!width) throw Error('Invalid Cluster lace VINT.');
          this.#continuation = width - 1;
          this.#vint = BigInt(byte & (255 >> width)) << BigInt(8 * this.#continuation);
          // Subtract the bias before converting to Number. An eight-byte
          // signed VINT can encode a small delta outside Number's exact range.
          if (this.#previous) this.#vint -= (1n << BigInt(7 * width - 1)) - 1n;
        } else {
          this.#continuation--;
          this.#vint += BigInt(byte) << BigInt(8 * this.#continuation);
        }
        if (this.#continuation) continue;
        this.#size = this.#previous + Number(this.#vint);
      }
      if (!Number.isSafeInteger(this.#size) || this.#size < 1 || this.#size > this.#remaining - this.#sizes) {
        throw Error('Invalid Cluster lace frame size.');
      }
      this.#remaining -= this.#size;
      this.#previous = this.#size;
      this.#size = 0;
      this.#sizes--;
      if (!this.#sizes) return true;
    }
    return false;
  }
}
