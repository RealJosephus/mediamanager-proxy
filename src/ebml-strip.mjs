// @ts-check

const ID_SEGMENT = 0x18538067;
const ID_CLUSTER = 0x1f43b675;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_CUES = 0x1c53bb6b;
const ID_ATTACHMENTS = 0x1941a469;
const ID_CHAPTERS = 0x1043a770;
const ID_TAGS = 0x1254c367;

const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_CLUSTER_SILENT_TRACKS = 0x5854;
const ID_CLUSTER_POSITION = 0xa7;
const ID_CLUSTER_PREV_SIZE = 0xab;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCK_VIRTUAL = 0xa2;
const ID_ENCRYPTED_BLOCK = 0xaf;
const ID_CRC32 = 0xbf;
const ID_VOID = 0xec;
const CLUSTER_CHILDREN = new Set([ID_CLUSTER_TIMESTAMP, ID_CLUSTER_SILENT_TRACKS, ID_CLUSTER_POSITION,
  ID_CLUSTER_PREV_SIZE, ID_SIMPLE_BLOCK, ID_BLOCK_GROUP]);

const SEGMENT_UNKNOWN_HEADER = new Uint8Array([
  0x18, 0x53, 0x80, 0x67,
  0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
]);

const CLUSTER_UNKNOWN_HEADER = new Uint8Array([
  0x1f, 0x43, 0xb6, 0x75,
  0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
]);

const TOP_LEVEL_4BYTE_IDS = new Set([
  0x1a45dfa3, ID_SEGMENT, ID_CLUSTER, ID_SEEK_HEAD, ID_INFO, ID_TRACKS, ID_CUES, ID_ATTACHMENTS, ID_CHAPTERS, ID_TAGS,
]);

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

/**
 * @typedef {Object} MatroskaStripStats
 * @property {number} rawBytes
 * @property {number} retainedBytes
 * @property {number} strippedBytes
 * @property {number} retainedBlocks
 * @property {number} strippedBlocks
 * @property {number} clustersEmitted
 * @property {number[]} strippedTrackNumbers
 */

// Only headers and metadata that precede a track decision may span input
// chunks in memory. An undecidable window must fall back to the original file.
const prefixLimit = 64 * 1024;
class Prefix {
  #bytes = new Uint8Array(0);
  length = 0;
  /** @param {Uint8Array} part */
  append(part) {
    const end = this.length + part.length;
    if (end > prefixLimit) throw Error('Matroska Cluster metadata exceeds the track probe budget.');
    if (end > this.#bytes.length) {
      const next = new Uint8Array(Math.min(prefixLimit, Math.max(end, 64, 2 * this.#bytes.length)));
      next.set(this.#bytes);
      this.#bytes = next;
    }
    this.#bytes.set(part, this.length);
    this.length = end;
  }
  take() {
    const bytes = this.#bytes.subarray(0, this.length);
    this.clear();
    return bytes;
  }
  clear() { this.length = 0; this.#bytes = new Uint8Array(0); }
}

// RFC 9559 section 10.3. Only the lace header needs inspection. In particular,
// an Xiph size can cross arbitrarily many chunks, so do not buffer the table.
class BlockLace {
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

export class MatroskaClusterStripper {
  /** @type {ReadonlySet<number>} */
  #keepTracks;
  /** @type {number | undefined} */
  #windowLength;
  #sparse;
  #pendingGap = 0;
  // EBML ID, length and optional block track VINT, timecode and flags.
  #scratch = new Uint8Array(4 + 8 + 8 + 3);
  /** @type {BlockLace | undefined} */
  #lace;
  #scratchLen = 0;
  #position = 0;
  #payloadEnd = 0;
  /** @type {boolean | Prefix} */
  #destination = false;
  #clusterEnd = 0;
  #clusterHeaderBytes = 0;
  #clusterPrefix = new Prefix();
  #timestamp = false;
  #groupEnd = 0;
  #groupPrefix = new Prefix();
  /** @type {boolean | undefined} */
  #groupKeep;
  #retainedBytes = 0;
  #strippedBytes = 0;
  #retainedBlocks = 0;
  #strippedBlocks = 0;
  #clustersEmitted = 0;
  /** @type {Set<number>} */
  #strippedTrackSet = new Set();

  /**
   * @param {Iterable<number>} keepTracks
   * @param {number} [windowLength] Exact byte size of one indexed Cluster.
   * @param {boolean} [preserveOffsets]
   */
  constructor(keepTracks, windowLength, preserveOffsets = windowLength !== undefined) {
    if (windowLength !== undefined && (!Number.isSafeInteger(windowLength) || windowLength < 5 || windowLength > 128 * 1024 * 1024)) {
      throw Error('Invalid Cluster length.');
    }
    if (preserveOffsets && windowLength === undefined) throw Error('Sparse output requires a Cluster window.');
    this.#windowLength = windowLength;
    this.#sparse = preserveOffsets;
    this.#keepTracks = new Set(Array.from(keepTracks, Number).filter(n => Number.isSafeInteger(n) && n > 0));
    if (!this.#keepTracks.size) throw Error('keepTracks must include at least one positive integer Matroska track number.');
  }

  finish() {
    if (this.#scratchLen || this.#payloadEnd > this.#position || this.#groupEnd
      || this.#clusterEnd && this.#clusterEnd !== Infinity
      || this.#windowLength !== undefined && (this.#position !== this.#windowLength || this.#clustersEmitted !== 1)) {
      throw Error('Incomplete Matroska Cluster.');
    }
    if (this.#clusterEnd === Infinity) this.#closeCluster();
  }

  /** @returns {MatroskaStripStats} */
  stats() {
    return {
      rawBytes: this.#position + this.#scratchLen, retainedBytes: this.#retainedBytes, strippedBytes: this.#strippedBytes,
      retainedBlocks: this.#retainedBlocks, strippedBlocks: this.#strippedBlocks, clustersEmitted: this.#clustersEmitted,
      strippedTrackNumbers: [...this.#strippedTrackSet].sort((a, b) => a - b),
    };
  }

  #closeCluster() {
    if (this.#windowLength !== undefined && !this.#timestamp) throw Error('Missing Cluster timestamp.');
    // Suppress blockless Clusters in a continuous stream. Indexed responses
    // always retain their timestamp, even if all media blocks were removed.
    this.#strippedBytes += this.#clusterHeaderBytes + this.#clusterPrefix.length;
    this.#clusterPrefix.clear();
    this.#clusterHeaderBytes = this.#clusterEnd = 0;
    this.#timestamp = false;
  }

  /** @param {Uint8Array} bytes @param {number} at */
  #header(bytes, at) {
    const available = bytes.length - at;
    const id = tryReadEbmlId(bytes, at, available);
    if (!id) return;
    const size = tryReadVintValue(bytes, at + id.width, available - id.width, true);
    if (!size) return;
    let length = id.width + size.width;
    const end = this.#position + length + size.value;
    let track;
    if (this.#groupEnd ? id.id === ID_BLOCK : this.#clusterEnd && id.id === ID_SIMPLE_BLOCK) {
      const number = tryReadVintValue(bytes, at + length, available - length, false);
      if (!number) return;
      track = number.value;
      length += number.width + 3;
      if (!Number.isSafeInteger(track) || !track || this.#position + length >= end) throw Error('Invalid Cluster block header.');
      if (available < length) return;
    }
    return { id: id.id, end, length, track };
  }

  /** @param {Uint8Array} chunk @param {(slice: Uint8Array) => void} emit */
  push(chunk, emit) {
    if (this.#windowLength !== undefined && this.#position + this.#scratchLen + chunk.length > this.#windowLength) {
      throw Error('The Matroska Cluster window exceeded its declared length.');
    }
    const flushGap = () => {
      const gap = this.#pendingGap;
      if (!gap) return;
      this.#pendingGap = 0;
      this.#retainedBytes += 6;
      emit(Uint8Array.of(ID_VOID, 0x84, gap >>> 24, gap >>> 16, gap >>> 8, gap));
    };
    /** @param {Uint8Array} part */
    const output = part => {
      if (!part.length) return;
      if (this.#pendingGap) flushGap();
      this.#retainedBytes += part.length;
      emit(part);
    };
    const openCluster = () => {
      if (!this.#clusterHeaderBytes) return;
      this.#clusterHeaderBytes = 0;
      this.#clustersEmitted++;
      output(CLUSTER_UNKNOWN_HEADER);
      if (this.#clusterPrefix.length) output(this.#clusterPrefix.take());
    };
    /** @param {Uint8Array} part */
    const write = part => {
      if (this.#destination === true) output(part);
      else if (this.#destination) this.#destination.append(part);
    };
    /** @param {number} length */
    const omit = length => {
      this.#strippedBytes += length;
      if (this.#sparse) this.#pendingGap += length;
    };

    let offset = 0;
    while (offset < chunk.length) {
      if (this.#position < this.#payloadEnd) {
        const take = Math.min(chunk.length - offset, this.#payloadEnd - this.#position);
        if (this.#lace) {
          if (this.#lace.read(chunk, offset, offset + take)) this.#lace = undefined;
          else if (this.#position + take === this.#payloadEnd) throw Error('Incomplete Cluster lace.');
        }
        if (this.#destination) write(chunk.subarray(offset, offset + take));
        offset += take;
        this.#position += take;
      } else {
        const carried = this.#scratchLen;
        const source = carried ? this.#scratch : chunk;
        const at = carried ? 0 : offset;
        if (carried) {
          const take = Math.min(chunk.length - offset, source.length - carried);
          source.set(chunk.subarray(offset, offset + take), carried);
          this.#scratchLen += take;
        }
        const field = this.#header(carried ? source.subarray(0, this.#scratchLen) : source, at);
        if (!field) {
          if (!carried) {
            this.#scratch.set(chunk.subarray(offset));
            this.#scratchLen = chunk.length - offset;
          }
          return;
        }
        const { id, length, track } = field;
        let { end } = field;
        // Never expose mutable header scratch to a queued stream consumer.
        const header = carried ? this.#scratch.slice(0, length) : chunk.subarray(offset, offset + length);
        offset += length - carried;
        this.#scratchLen = 0;
        const start = this.#position;
        this.#position += length;
        if (!this.#groupEnd && this.#clusterEnd === Infinity && TOP_LEVEL_4BYTE_IDS.has(id)) this.#closeCluster();
        // Never forward an unclassified frame as metadata of a retained track.
        // Omitted groups also need validation even after seeing their Block.
        if (id === ID_ENCRYPTED_BLOCK || id === ID_BLOCK_VIRTUAL || (id === ID_BLOCK && !this.#groupEnd)
          || ((!this.#clusterEnd || this.#groupEnd) && CLUSTER_CHILDREN.has(id))) {
          throw Error('Misplaced or unsupported Cluster child.');
        }
        if (!this.#clusterEnd) {
          if (this.#windowLength !== undefined) {
            if (end === Infinity && this.#sparse) end = this.#windowLength;
            if (start || id !== ID_CLUSTER || end !== this.#windowLength) throw Error('Expected one complete Matroska Cluster.');
          }
          if (id === ID_SEGMENT) output(SEGMENT_UNKNOWN_HEADER);
          else if (id === ID_CLUSTER) {
            this.#clusterEnd = end;
            this.#clusterHeaderBytes = length;
            if (this.#windowLength !== undefined) openCluster();
          } else {
            if (!Number.isSafeInteger(end)) throw Error('Invalid Segment child size.');
            output(header);
            this.#destination = true;
            this.#payloadEnd = end;
          }
        } else {
          if (!Number.isSafeInteger(end) || end > (this.#groupEnd || this.#clusterEnd) || TOP_LEVEL_4BYTE_IDS.has(id)) {
            throw Error('Invalid Cluster element boundary.');
          }
          if (!this.#groupEnd && id === ID_BLOCK_GROUP) {
            this.#groupEnd = end;
            this.#groupKeep = undefined;
            this.#groupPrefix.append(header);
          } else {
            if (track !== undefined) {
              const mode = (header[length - 1] >> 1) & 3;
              if (mode) this.#lace = new BlockLace(mode, end - this.#position);
              const keep = this.#keepTracks.has(track);
              if (this.#groupEnd && this.#groupKeep !== undefined) throw Error('Duplicate Block in Cluster group.');
              if (keep) {
                this.#retainedBlocks++;
                openCluster();
                if (this.#groupEnd) output(this.#groupPrefix.take());
              } else {
                this.#strippedBlocks++;
                this.#strippedTrackSet.add(track);
                omit((this.#groupEnd || end) - start + this.#groupPrefix.length);
                this.#groupPrefix.clear();
              }
              if (this.#groupEnd) this.#groupKeep = keep;
              this.#destination = keep;
            } else if (this.#groupEnd) {
              this.#destination = this.#groupKeep ?? this.#groupPrefix;
            } else if (id === ID_CLUSTER_PREV_SIZE || id === ID_CLUSTER_POSITION || id === ID_CRC32 || id === ID_VOID) {
              omit(end - start);
              this.#destination = false;
            } else {
              if (id === ID_CLUSTER_TIMESTAMP) {
                if (this.#timestamp || end - this.#position > 8) throw Error('Invalid Cluster timestamp.');
                this.#timestamp = true;
              } else if (id !== ID_CLUSTER_SILENT_TRACKS) openCluster();
              this.#destination = this.#clusterHeaderBytes ? this.#clusterPrefix : true;
            }
            write(header);
            this.#payloadEnd = end;
          }
        }
      }
      if (this.#position === this.#groupEnd) {
        if (this.#groupKeep === undefined) throw Error('Missing Block in Cluster group.');
        this.#groupEnd = 0;
      }
      if (this.#position === this.#clusterEnd) {
        flushGap();
        this.#closeCluster();
      }
    }
  }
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

/**
 * Create a WinterCG TransformStream that rewrites Matroska Clusters to EBML unknown length
 * and zero-copy strips unselected SimpleBlock / BlockGroup payloads on the fly.
 *
 * @param {{ keepTracks: Iterable<number>, windowLength?: number, preserveOffsets?: boolean, onStats?: (stats: MatroskaStripStats) => void }} options
 * @returns {{ stream: TransformStream<Uint8Array, Uint8Array>, getStats: () => MatroskaStripStats }}
 */
export function createMatroskaStripStream(options) {
  const stripper = new MatroskaClusterStripper(options.keepTracks, options.windowLength, !!options.preserveOffsets);
  /** @type {TransformStream<Uint8Array, Uint8Array>} */
  const stream = new TransformStream({
    transform(chunk, controller) { stripper.push(chunk, slice => controller.enqueue(slice)); },
    flush() {
      stripper.finish();
      options.onStats?.(stripper.stats());
    },
  });
  return {
    stream,
    getStats: () => stripper.stats(),
  };
}

/**
 * Synchronous helper for single-buffer Cluster window stripping and micro-benchmarks.
 * @param {Uint8Array} input
 * @param {Iterable<number>} keepTracks
 * @param {{ preserveOffsets?: boolean }} [options]
 * @returns {{ output: Uint8Array, stats: MatroskaStripStats }}
 */
export function stripMatroskaClusterBuffer(input, keepTracks, options) {
  const stripper = new MatroskaClusterStripper(keepTracks, options?.preserveOffsets ? input.byteLength : undefined);
  /** @type {Uint8Array[]} */
  const slices = [];
  let total = 0;
  stripper.push(input, slice => {
    slices.push(slice);
    total += slice.byteLength;
  });
  stripper.finish();
  return {
    output: slices.length === 1 ? slices[0] : concatUint8Arrays(slices, total),
    stats: stripper.stats(),
  };
}
