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
const ID_CRC32 = 0xbf;
const ID_VOID = 0xec;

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

const STATE_TOP_HEADER = 0;
const STATE_TOP_PASSTHROUGH = 1;
const STATE_CLUSTER_CHILD_HEADER = 2;
const STATE_CLUSTER_BUFFER_META = 3;
const STATE_CLUSTER_PASSTHROUGH = 4;
const STATE_CLUSTER_SKIP = 5;
const STATE_SIMPLE_BLOCK_TRACK = 6;
const STATE_BLOCK_GROUP_PROBE = 7;

const MAX_BLOCK_GROUP_PROBE_BYTES = 65536;

export class MatroskaClusterStripper {
  /** @type {ReadonlySet<number>} */
  #keepTracks;
  /** @type {number | undefined} */
  #sparseLength;
  #pendingGap = 0;
  #state = STATE_TOP_HEADER;
  /** @type {Uint8Array} */
  #scratch = new Uint8Array(64);
  #scratchLen = 0;

  #remainingTop = 0;
  #clusterRemaining = 0;
  #clusterRawHeaderBytes = 0;
  #clusterHeaderEmitted = false;
  /** @type {Uint8Array[]} */
  #clusterPrefix = [];
  #clusterPrefixBytes = 0;

  #childRemaining = 0;
  /** @type {Uint8Array | null} */
  #pendingElementHeader = null;
  /** @type {Uint8Array[]} */
  #metaChunks = [];

  /** @type {Uint8Array[]} */
  #groupProbeChunks = [];
  #groupProbeLen = 0;
  #groupProbeCursor = 0;

  #rawBytes = 0;
  #retainedBytes = 0;
  #strippedBytes = 0;
  #retainedBlocks = 0;
  #strippedBlocks = 0;
  #clustersEmitted = 0;
  /** @type {Set<number>} */
  #strippedTrackSet = new Set();

  /**
   * @param {Iterable<number>} keepTracks
   * @param {number} [sparseLength] Exact byte size of a single indexed Cluster.
   */
  constructor(keepTracks, sparseLength) {
    if (sparseLength !== undefined && (!Number.isSafeInteger(sparseLength) || sparseLength < 5 || sparseLength > 128 * 1024 * 1024)) {
      throw new Error('Invalid sparse Cluster length.');
    }
    this.#sparseLength = sparseLength;
    const set = new Set(Array.from(keepTracks, n => Number(n)).filter(n => Number.isInteger(n) && n > 0));
    if (set.size === 0) {
      throw new Error('keepTracks must include at least one positive integer Matroska track number.');
    }
    this.#keepTracks = set;
  }

  finish() {
    if (this.#sparseLength !== undefined && (this.#rawBytes !== this.#sparseLength || this.#clustersEmitted !== 1
      || this.#state !== STATE_TOP_HEADER || this.#scratchLen || this.#pendingGap)) {
      throw new Error('Incomplete sparse Matroska Cluster.');
    }
  }

  /** @returns {MatroskaStripStats} */
  stats() {
    return {
      rawBytes: this.#rawBytes,
      retainedBytes: this.#retainedBytes,
      strippedBytes: this.#strippedBytes,
      retainedBlocks: this.#retainedBlocks,
      strippedBlocks: this.#strippedBlocks,
      clustersEmitted: this.#clustersEmitted,
      strippedTrackNumbers: [...this.#strippedTrackSet].sort((a, b) => a - b),
    };
  }

  /**
   * @param {Uint8Array} chunk
   * @param {(slice: Uint8Array) => void} emit
   */
  push(chunk, emit) {
    if (!chunk || chunk.byteLength === 0) return;
    this.#rawBytes += chunk.byteLength;
    let offset = 0;
    const end = chunk.byteLength;

    // A Cluster-level Void carries the original size of a contiguous gap, including
    // its element headers. Nested Voids in retained BlockGroups stay opaque.
    const flushGap = () => {
      if (!this.#pendingGap) return;
      const gap = this.#pendingGap;
      this.#pendingGap = 0;
      this.#retainedBytes += 6;
      emit(Uint8Array.of(ID_VOID, 0x84, gap >>> 24, gap >>> 16, gap >>> 8, gap));
    };

    const omit = (/** @type {number} */ size) => {
      this.#strippedBytes += size;
      if (this.#sparseLength !== undefined) this.#pendingGap += size;
    };

    const output = (/** @type {Uint8Array} */ bytes) => {
      if (bytes.byteLength === 0) return;
      if (this.#pendingGap) flushGap();
      this.#retainedBytes += bytes.byteLength;
      emit(bytes);
    };

    const ensureClusterEmitted = () => {
      if (this.#clusterHeaderEmitted) return;
      this.#clusterHeaderEmitted = true;
      this.#clustersEmitted++;
      output(CLUSTER_UNKNOWN_HEADER);
      for (const piece of this.#clusterPrefix) output(piece);
      this.#clusterPrefix.length = 0;
      this.#clusterPrefixBytes = 0;
    };

    const finishClusterIfDone = () => {
      if (this.#clusterRemaining > 0) return false;
      if (this.#pendingGap) flushGap();
      if (!this.#clusterHeaderEmitted) {
        this.#strippedBytes += this.#clusterRawHeaderBytes + this.#clusterPrefixBytes;
      }
      this.#clusterPrefix.length = 0;
      this.#clusterPrefixBytes = 0;
      this.#clusterHeaderEmitted = false;
      this.#clusterRawHeaderBytes = 0;
      this.#state = STATE_TOP_HEADER;
      return true;
    };

    /**
     * Pull bytes into #scratch until `needed` bytes are present or chunk is exhausted.
     * Returns number of bytes copied from chunk.
     * @param {number} needed
     */
    const fillScratch = (needed) => {
      if (this.#scratchLen >= needed || offset >= end) return;
      if (needed > this.#scratch.byteLength) {
        const grown = new Uint8Array(Math.max(needed, this.#scratch.byteLength * 2));
        grown.set(this.#scratch.subarray(0, this.#scratchLen), 0);
        this.#scratch = grown;
      }
      const take = Math.min(needed - this.#scratchLen, end - offset);
      this.#scratch.set(chunk.subarray(offset, offset + take), this.#scratchLen);
      this.#scratchLen += take;
      offset += take;
    };

    /**
     * Consume `count` bytes from the front of #scratch.
     * @param {number} count
     */
    const shiftScratch = (count) => {
      const taken = this.#scratch.slice(0, count);
      const rest = this.#scratchLen - count;
      if (rest > 0) {
        this.#scratch.copyWithin(0, count, this.#scratchLen);
      }
      this.#scratchLen = rest;
      return taken;
    };

    while (offset < end || this.#scratchLen > 0) {
      if (this.#state === STATE_TOP_PASSTHROUGH) {
        if (this.#scratchLen > 0) {
          const take = Math.min(this.#scratchLen, this.#remainingTop);
          output(shiftScratch(take));
          this.#remainingTop -= take;
          if (this.#remainingTop === 0) this.#state = STATE_TOP_HEADER;
          continue;
        }
        const take = Math.min(end - offset, this.#remainingTop);
        output(chunk.subarray(offset, offset + take));
        offset += take;
        this.#remainingTop -= take;
        if (this.#remainingTop === 0) this.#state = STATE_TOP_HEADER;
        continue;
      }

      if (this.#state === STATE_CLUSTER_PASSTHROUGH) {
        if (this.#scratchLen > 0) {
          const take = Math.min(this.#scratchLen, this.#childRemaining);
          output(shiftScratch(take));
          this.#childRemaining -= take;
          this.#clusterRemaining -= take;
          if (this.#childRemaining === 0) {
            if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
          }
          continue;
        }
        const take = Math.min(end - offset, this.#childRemaining);
        output(chunk.subarray(offset, offset + take));
        offset += take;
        this.#childRemaining -= take;
        this.#clusterRemaining -= take;
        if (this.#childRemaining === 0) {
          if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
        }
        continue;
      }

      if (this.#state === STATE_CLUSTER_SKIP) {
        if (this.#scratchLen > 0) {
          const take = Math.min(this.#scratchLen, this.#childRemaining);
          shiftScratch(take);
          this.#childRemaining -= take;
          this.#clusterRemaining -= take;
          if (this.#childRemaining === 0) {
            if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
          }
          continue;
        }
        const take = Math.min(end - offset, this.#childRemaining);
        offset += take;
        this.#childRemaining -= take;
        this.#clusterRemaining -= take;
        if (this.#childRemaining === 0) {
          if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
        }
        continue;
      }

      if (this.#state === STATE_CLUSTER_BUFFER_META) {
        if (this.#scratchLen > 0) {
          const take = Math.min(this.#scratchLen, this.#childRemaining);
          const part = shiftScratch(take);
          this.#metaChunks.push(part);
          this.#childRemaining -= take;
          this.#clusterRemaining -= take;
        } else if (offset < end) {
          const take = Math.min(end - offset, this.#childRemaining);
          this.#metaChunks.push(chunk.slice(offset, offset + take));
          offset += take;
          this.#childRemaining -= take;
          this.#clusterRemaining -= take;
        }
        if (this.#childRemaining === 0) {
          if (this.#clusterHeaderEmitted) {
            if (this.#pendingElementHeader) output(this.#pendingElementHeader);
            for (const m of this.#metaChunks) output(m);
          } else {
            if (this.#pendingElementHeader) {
              this.#clusterPrefix.push(this.#pendingElementHeader);
              this.#clusterPrefixBytes += this.#pendingElementHeader.byteLength;
            }
            for (const m of this.#metaChunks) {
              this.#clusterPrefix.push(m);
              this.#clusterPrefixBytes += m.byteLength;
            }
          }
          this.#pendingElementHeader = null;
          this.#metaChunks.length = 0;
          if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
        } else if (offset >= end && this.#scratchLen === 0) {
          break;
        }
        continue;
      }

      if (this.#state === STATE_TOP_HEADER) {
        fillScratch(12);
        const idParsed = tryReadEbmlId(this.#scratch, 0, this.#scratchLen, 4);
        if (!idParsed) break;
        const sizeParsed = tryReadVintValue(this.#scratch, idParsed.width, this.#scratchLen - idParsed.width, true, 8);
        if (!sizeParsed) {
          if (offset < end) {
            fillScratch(idParsed.width + 8);
            continue;
          }
          break;
        }
        const headerTotal = idParsed.width + sizeParsed.width;
        const rawHeader = shiftScratch(headerTotal);

        if (this.#sparseLength !== undefined && (idParsed.id !== ID_CLUSTER || this.#clustersEmitted
          || headerTotal >= this.#sparseLength || !sizeParsed.unknown && headerTotal + sizeParsed.value !== this.#sparseLength)) {
          throw new Error('Expected one complete Matroska Cluster.');
        }
        if (idParsed.id === ID_SEGMENT) {
          output(SEGMENT_UNKNOWN_HEADER);
          continue;
        }
        if (idParsed.id === ID_CLUSTER) {
          // A closed sparse request can bound an unknown-size Cluster. Inspect
          // child boundaries below so a missing index entry cannot hide a sibling.
          this.#clusterRemaining = sizeParsed.unknown && this.#sparseLength !== undefined
            ? this.#sparseLength - headerTotal : sizeParsed.value;
          this.#clusterRawHeaderBytes = headerTotal;
          this.#clusterHeaderEmitted = false;
          this.#clusterPrefix.length = 0;
          this.#clusterPrefixBytes = 0;
          if (this.#sparseLength !== undefined) ensureClusterEmitted();
          if (this.#clusterRemaining === 0) {
            finishClusterIfDone();
            continue;
          }
          this.#state = STATE_CLUSTER_CHILD_HEADER;
          continue;
        }
        output(rawHeader);
        if (sizeParsed.value > 0) {
          this.#remainingTop = sizeParsed.value;
          this.#state = STATE_TOP_PASSTHROUGH;
        }
        continue;
      }

      if (this.#state === STATE_CLUSTER_CHILD_HEADER) {
        if (finishClusterIfDone()) continue;
        const maxNeeded = Number.isFinite(this.#clusterRemaining) ? Math.min(12, this.#clusterRemaining) : 12;
        fillScratch(maxNeeded);
        if (this.#scratchLen === 0) break;

        if (!Number.isFinite(this.#clusterRemaining)) {
          if (this.#scratchLen < 4 && offset >= end && vintWidth(this.#scratch[0]) === 4) break;
          if (this.#scratchLen >= 4) {
            const peek4 = ((this.#scratch[0] * 256 + this.#scratch[1]) * 256 + this.#scratch[2]) * 256 + this.#scratch[3];
            if (TOP_LEVEL_4BYTE_IDS.has(peek4)) {
              this.#clusterRemaining = 0;
              finishClusterIfDone();
              continue;
            }
          }
        }

        const idParsed = tryReadEbmlId(this.#scratch, 0, this.#scratchLen, 4);
        if (this.#sparseLength !== undefined && (vintWidth(this.#scratch[0]) >= this.#clusterRemaining
          || idParsed && this.#scratchLen > idParsed.width
            && idParsed.width + vintWidth(this.#scratch[idParsed.width]) > this.#clusterRemaining)) {
          throw new Error('Truncated Cluster element header.');
        }
        if (!idParsed) break;
        if (this.#sparseLength !== undefined && TOP_LEVEL_4BYTE_IDS.has(idParsed.id)) {
          throw new Error('Sparse Cluster window crosses a Segment element boundary.');
        }
        const sizeParsed = tryReadVintValue(this.#scratch, idParsed.width, this.#scratchLen - idParsed.width, true, 8);
        if (!sizeParsed) {
          if (offset < end) {
            fillScratch(idParsed.width + 8);
            continue;
          }
          break;
        }
        const headerTotal = idParsed.width + sizeParsed.width;
        const rawHeader = shiftScratch(headerTotal);
        this.#clusterRemaining -= headerTotal;
        if (this.#sparseLength !== undefined && sizeParsed.value > this.#clusterRemaining) {
          throw new Error('Element exceeds the sparse Cluster boundary.');
        }
        const childSize = Number.isFinite(this.#clusterRemaining)
          ? Math.min(sizeParsed.value, Math.max(0, this.#clusterRemaining))
          : sizeParsed.value;

        if (idParsed.id === ID_SIMPLE_BLOCK) {
          if (this.#sparseLength !== undefined && childSize < 4) throw new Error('Truncated sparse Cluster SimpleBlock.');
          if (childSize === 0) {
            omit(headerTotal);
            finishClusterIfDone();
            continue;
          }
          this.#pendingElementHeader = rawHeader;
          this.#childRemaining = childSize;
          this.#state = STATE_SIMPLE_BLOCK_TRACK;
          continue;
        }

        if (idParsed.id === ID_BLOCK_GROUP) {
          if (childSize === 0) {
            omit(headerTotal);
            finishClusterIfDone();
            continue;
          }
          this.#pendingElementHeader = rawHeader;
          this.#childRemaining = childSize;
          this.#groupProbeChunks.length = 0;
          this.#groupProbeLen = 0;
          this.#groupProbeCursor = 0;
          this.#state = STATE_BLOCK_GROUP_PROBE;
          continue;
        }

        if (this.#sparseLength === undefined && (idParsed.id === ID_CLUSTER_TIMESTAMP || idParsed.id === ID_CLUSTER_SILENT_TRACKS)) {
          if (childSize === 0) {
            if (this.#clusterHeaderEmitted) output(rawHeader);
            else {
              this.#clusterPrefix.push(rawHeader);
              this.#clusterPrefixBytes += rawHeader.byteLength;
            }
            finishClusterIfDone();
            continue;
          }
          this.#pendingElementHeader = rawHeader;
          this.#childRemaining = childSize;
          this.#metaChunks.length = 0;
          this.#state = STATE_CLUSTER_BUFFER_META;
          continue;
        }

        if (
          idParsed.id === ID_CLUSTER_PREV_SIZE
          || idParsed.id === ID_CLUSTER_POSITION
          || idParsed.id === ID_CRC32
          || idParsed.id === ID_VOID
        ) {
          omit(headerTotal + childSize);
          if (childSize === 0) {
            finishClusterIfDone();
          } else {
            this.#childRemaining = childSize;
            this.#state = STATE_CLUSTER_SKIP;
          }
          continue;
        }

        // Preserve any other Cluster child transparently when Cluster is active.
        ensureClusterEmitted();
        output(rawHeader);
        if (childSize > 0) {
          this.#childRemaining = childSize;
          this.#state = STATE_CLUSTER_PASSTHROUGH;
        } else {
          finishClusterIfDone();
        }
        continue;
      }

      if (this.#state === STATE_SIMPLE_BLOCK_TRACK) {
        const maxTrackBytes = Math.min(4, this.#childRemaining);
        fillScratch(maxTrackBytes);
        if (this.#sparseLength !== undefined && this.#scratchLen && vintWidth(this.#scratch[0]) + 3 > this.#childRemaining) {
          throw new Error('Truncated sparse Cluster track header.');
        }
        const trackParsed = tryReadVintValue(this.#scratch, 0, Math.min(this.#scratchLen, maxTrackBytes), false, 4);
        if (!trackParsed) break;
        const trackBytes = shiftScratch(trackParsed.width);
        const headerBytes = /** @type {Uint8Array} */ (this.#pendingElementHeader);
        this.#pendingElementHeader = null;
        this.#childRemaining -= trackParsed.width;
        this.#clusterRemaining -= trackParsed.width;

        if (this.#keepTracks.has(trackParsed.value)) {
          this.#retainedBlocks++;
          ensureClusterEmitted();
          output(headerBytes);
          output(trackBytes);
          if (this.#childRemaining === 0) {
            if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
          } else {
            this.#state = STATE_CLUSTER_PASSTHROUGH;
          }
        } else {
          this.#strippedBlocks++;
          this.#strippedTrackSet.add(trackParsed.value);
          omit(headerBytes.byteLength + trackParsed.width + this.#childRemaining);
          if (this.#childRemaining === 0) {
            if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
          } else {
            this.#state = STATE_CLUSTER_SKIP;
          }
        }
        continue;
      }

      if (this.#state === STATE_BLOCK_GROUP_PROBE) {
        const probeCap = Math.min(this.#childRemaining, MAX_BLOCK_GROUP_PROBE_BYTES - this.#groupProbeLen);
        if (probeCap > 0) {
          if (this.#scratchLen > 0) {
            const take = Math.min(this.#scratchLen, probeCap);
            const part = shiftScratch(take);
            this.#groupProbeChunks.push(part);
            this.#groupProbeLen += take;
            this.#childRemaining -= take;
            this.#clusterRemaining -= take;
          } else if (offset < end) {
            const take = Math.min(end - offset, probeCap);
            const part = chunk.slice(offset, offset + take);
            offset += take;
            this.#groupProbeChunks.push(part);
            this.#groupProbeLen += take;
            this.#childRemaining -= take;
            this.#clusterRemaining -= take;
          }
        }

        const merged = this.#groupProbeChunks.length === 1
          ? this.#groupProbeChunks[0]
          : concatUint8Arrays(this.#groupProbeChunks, this.#groupProbeLen);
        if (this.#groupProbeChunks.length > 1) {
          this.#groupProbeChunks = [merged];
        }

        let resolvedTrack = /** @type {number | null} */ (null);
        let needMore = false;

        while (this.#groupProbeCursor < merged.byteLength) {
          const avail = merged.byteLength - this.#groupProbeCursor;
          let subId;
          let subSize;
          try {
            subId = tryReadEbmlId(merged, this.#groupProbeCursor, avail, 4);
            if (!subId) { needMore = true; break; }
            subSize = tryReadVintValue(merged, this.#groupProbeCursor + subId.width, avail - subId.width, true, 8);
            if (!subSize) { needMore = true; break; }
          } catch {
            resolvedTrack = -1;
            break;
          }
          const subHeaderLen = subId.width + subSize.width;
          if (subId.id === ID_BLOCK) {
            const trackAvail = avail - subHeaderLen;
            const trackParsed = tryReadVintValue(merged, this.#groupProbeCursor + subHeaderLen, trackAvail, false, 4);
            if (!trackParsed) { needMore = true; break; }
            resolvedTrack = trackParsed.value;
            break;
          }
          const nextCursor = this.#groupProbeCursor + subHeaderLen + subSize.value;
          if (nextCursor > merged.byteLength) {
            needMore = true;
            break;
          }
          this.#groupProbeCursor = nextCursor;
        }

        if (resolvedTrack === null && this.#childRemaining > 0 && this.#groupProbeLen < MAX_BLOCK_GROUP_PROBE_BYTES) {
          if (offset < end || this.#scratchLen > 0) continue;
          break;
        }

        const headerBytes = /** @type {Uint8Array} */ (this.#pendingElementHeader);
        this.#pendingElementHeader = null;
        this.#groupProbeChunks.length = 0;

        // If Block track was undetermined within the bounded probe cap, conservatively keep the BlockGroup.
        const keep = resolvedTrack === null || resolvedTrack <= 0 || this.#keepTracks.has(resolvedTrack);
        if (keep) {
          this.#retainedBlocks++;
          ensureClusterEmitted();
          output(headerBytes);
          output(merged);
          if (this.#childRemaining === 0) {
            if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
          } else {
            this.#state = STATE_CLUSTER_PASSTHROUGH;
          }
        } else {
          this.#strippedBlocks++;
          if (resolvedTrack !== null) this.#strippedTrackSet.add(resolvedTrack);
          omit(headerBytes.byteLength + merged.byteLength + this.#childRemaining);
          if (this.#childRemaining === 0) {
            if (!finishClusterIfDone()) this.#state = STATE_CLUSTER_CHILD_HEADER;
          } else {
            this.#state = STATE_CLUSTER_SKIP;
          }
        }
        continue;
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
  const { windowLength } = options;
  if (options.preserveOffsets && windowLength === undefined) throw new Error('Sparse output requires a Cluster window.');
  const stripper = new MatroskaClusterStripper(options.keepTracks, options.preserveOffsets ? windowLength : undefined);
  let bytesRead = 0;
  /** @type {TransformStream<Uint8Array, Uint8Array>} */
  const stream = new TransformStream({
    transform(chunk, controller) {
      if (windowLength !== undefined) {
        for (let offset = 0; offset < chunk.byteLength && bytesRead + offset < 4; offset++) {
          if (chunk[offset] !== CLUSTER_UNKNOWN_HEADER[bytesRead + offset]) throw new Error('The byte window must start at a Matroska Cluster.');
        }
        bytesRead += chunk.byteLength;
        if (bytesRead > windowLength) throw new Error('The Matroska Cluster window exceeded its declared length.');
      }
      stripper.push(chunk, slice => controller.enqueue(slice));
    },
    flush() {
      if (windowLength !== undefined && (bytesRead < 5 || bytesRead !== windowLength)) throw new Error('The Matroska Cluster window is truncated.');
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
