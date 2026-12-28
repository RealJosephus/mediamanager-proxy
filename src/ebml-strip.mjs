// @ts-check

import {
  ID_SEGMENT, ID_CLUSTER, ID_CLUSTER_TIMESTAMP, ID_CLUSTER_SILENT_TRACKS, ID_CLUSTER_POSITION,
  ID_CLUSTER_PREV_SIZE, ID_BLOCK_GROUP, ID_BLOCK, ID_BLOCK_DURATION, ID_BLOCK_VIRTUAL, ID_ENCRYPTED_BLOCK,
  ID_CRC32, ID_VOID, CLUSTER_CHILDREN, segmentHeader, clusterHeader, TOP_LEVEL_4BYTE_IDS,
  BlockLace, readElementHeader, Prefix, concatUint8Arrays, sourceSpans, SegmentBounds, WindowBudget, WindowCoverage, STALE_SEGMENT_FIELDS,
} from './matroska-elements.mjs';
import { checkedTrackSet } from './track-selection.mjs';
import { transformMediaBody } from './media-range.mjs';
export { concatUint8Arrays };
export { vintWidth } from './matroska-elements.mjs';

/** @typedef {ReturnType<MatroskaClusterStripper['stats']>} MatroskaStripStats */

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
  #segment = new SegmentBounds();
  /** @type {WindowCoverage | undefined} */
  #coverage;
  /** @type {WindowBudget | undefined} */
  #budget;
  #groupElements = 0;
  #groupDuration = false;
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
    if (windowLength !== undefined) this.#budget = new WindowBudget();
    this.#sparse = preserveOffsets;
    this.#keepTracks = checkedTrackSet(keepTracks);
  }

  /** Verify a relay without rewriting the received bytes or buffering frames.
   * @param {{keepTracks: Iterable<number>, windowLength: number, preserveOffsets?: boolean, encodedLength?: number}} options */
  static verifyWindow(options) {
    const parser = new MatroskaClusterStripper(options.keepTracks);
    const { encodedLength } = options;
    parser.#coverage = new WindowCoverage(options.windowLength, !!options.preserveOffsets, encodedLength);
    parser.#budget = new WindowBudget();
    const discard = () => {};
    return {
      /** @param {Uint8Array} bytes */
      push(bytes) {
        if (encodedLength !== undefined && parser.#position + parser.#scratchLen + bytes.length > encodedLength) {
          throw Error('Filtered Cluster exceeded its encoded length.');
        }
        parser.push(bytes, discard);
      },
      finish() {
        parser.finish();
        if (encodedLength !== undefined && parser.#position !== encodedLength) throw Error('Incomplete encoded Cluster.');
      },
    };
  }

  finish() {
    if (this.#segment.end !== Infinity && this.#position < this.#segment.end) throw Error('Incomplete Matroska Segment.');
    if (this.#scratchLen || this.#payloadEnd > this.#position || this.#groupEnd
      || this.#clusterEnd && this.#clusterEnd !== Infinity
      || this.#windowLength !== undefined && (this.#position !== this.#windowLength || this.#clustersEmitted !== 1)) {
      throw Error('Incomplete Matroska Cluster.');
    }
    if (this.#clusterEnd === Infinity) this.#closeCluster();
    this.#coverage?.finish();
  }

  stats() {
    return {
      rawBytes: this.#position + this.#scratchLen, retainedBytes: this.#retainedBytes, strippedBytes: this.#strippedBytes,
      retainedBlocks: this.#retainedBlocks, strippedBlocks: this.#strippedBlocks, clustersEmitted: this.#clustersEmitted,
      strippedTrackNumbers: [...this.#strippedTrackSet].sort((a, b) => a - b),
    };
  }

  #closeCluster() {
    if (!this.#timestamp) throw Error('Missing Cluster timestamp.');
    // Suppress blockless Clusters in a continuous stream. Indexed responses
    // always retain their timestamp, even if all media blocks were removed.
    this.#strippedBytes += this.#clusterHeaderBytes + this.#clusterPrefix.length;
    this.#clusterPrefix.clear();
    this.#clusterHeaderBytes = this.#clusterEnd = 0;
    this.#timestamp = false;
  }

  /** @param {Uint8Array} chunk @param {(slice: Uint8Array) => void} emit */
  push(chunk, emit) {
    if (this.#windowLength !== undefined && this.#position + this.#scratchLen + chunk.length > this.#windowLength) {
      throw Error('The Matroska Cluster window exceeded its declared length.');
    }
    const flushGap = () => {
      const gap = this.#pendingGap;
      if (!gap) return;
      this.#budget?.gap();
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
      output(clusterHeader());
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
        this.#coverage?.payload(chunk, offset, offset + take);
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
        const field = readElementHeader(carried ? source.subarray(0, this.#scratchLen) : source, at,
          this.#position, !!this.#groupEnd, !!this.#clusterEnd, !!this.#budget);
        if (!field) {
          if (!carried) {
            this.#scratch.set(chunk.subarray(offset));
            this.#scratchLen = chunk.length - offset;
          }
          break;
        }
        const { id, length, track } = field;
        let { end } = field;
        // Never expose mutable header scratch to a queued stream consumer.
        const header = carried ? this.#scratch.slice(0, length) : chunk.subarray(offset, offset + length);
        offset += length - carried;
        this.#scratchLen = 0;
        const start = this.#position;
        this.#position += length;
        if (!this.#groupEnd) this.#coverage?.element(id, start, length, end);
        if (this.#windowLength === undefined) this.#segment.accept(id, start, this.#position, end);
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
          if (id === ID_SEGMENT) output(segmentHeader());
          else if (id === ID_CLUSTER) {
            this.#clusterEnd = end;
            this.#clusterHeaderBytes = length;
            if (this.#windowLength !== undefined || this.#coverage) openCluster();
          } else {
            if (!Number.isSafeInteger(end)) throw Error('Invalid Segment child size.');
            this.#destination = !STALE_SEGMENT_FIELDS.has(id);
            if (this.#destination) output(header);
            else omit(end - start);
            this.#payloadEnd = end;
          }
        } else {
          if (!Number.isSafeInteger(end) || end > (this.#groupEnd || this.#clusterEnd) || TOP_LEVEL_4BYTE_IDS.has(id)) {
            throw Error('Invalid Cluster element boundary.');
          }
          if (!this.#groupEnd && id === ID_BLOCK_GROUP) {
            this.#groupEnd = end;
            this.#groupElements = 1;
            this.#groupDuration = false;
            this.#groupKeep = undefined;
            this.#groupPrefix.append(header);
          } else {
            if (track !== undefined) {
              const mode = (header[length - 1] >> 1) & 3;
              if (mode) this.#lace = new BlockLace(mode, end - this.#position);
              const keep = this.#keepTracks.has(track);
              if (!keep && this.#coverage) throw Error('Unexpected track in filtered Cluster.');
              if (this.#groupEnd && this.#groupKeep !== undefined) throw Error('Duplicate Block in Cluster group.');
              if (keep) {
                // The group and pre-Block metadata only become part of the
                // response once its track is known.
                this.#budget?.elements(this.#groupEnd ? this.#groupElements + 1 : 1);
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
              if (id === ID_BLOCK_DURATION) {
                if (this.#groupDuration) throw Error('Duplicate Block duration.');
                this.#groupDuration = true;
              }
              if (this.#groupKeep === undefined) this.#groupElements++;
              else if (this.#groupKeep) this.#budget?.elements();
              this.#destination = this.#groupKeep ?? this.#groupPrefix;
            } else if (id === ID_CLUSTER_PREV_SIZE || id === ID_CLUSTER_POSITION || id === ID_CRC32 || id === ID_VOID) {
              if (this.#coverage) this.#budget?.gap();
              omit(end - start);
              this.#destination = false;
            } else {
              this.#budget?.elements();
              if (id === ID_CLUSTER_TIMESTAMP) {
                if (this.#timestamp) throw Error('Duplicate Cluster timestamp.');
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
      if (this.#position === this.#clusterEnd || this.#clusterEnd === Infinity && this.#position === this.#segment.end) {
        flushGap();
        this.#closeCluster();
      }
    }
    this.#clusterPrefix.persist();
    this.#groupPrefix.persist();
  }
}

/** @typedef {{ keepTracks: Iterable<number>, windowLength?: number, preserveOffsets?: boolean, onStats?: (stats: MatroskaStripStats) => void }} StripOptions */

/** @param {StripOptions} options */
function stripOperations(options) {
  const stripper = new MatroskaClusterStripper(options.keepTracks, options.windowLength, !!options.preserveOffsets);
  return {
    getStats: () => stripper.stats(),
    /** @param {Uint8Array} chunk @param {{ enqueue(bytes: Uint8Array): void }} controller */
    transform(chunk, controller) {
      const spans = sourceSpans(chunk, slice => controller.enqueue(slice));
      stripper.push(chunk, spans.append);
      spans.flush();
    },
    flush() {
      stripper.finish();
      options.onStats?.(stripper.stats());
    },
  };
}

/** Create a WinterCG transform for callers that supply their own writer.
 * @param {StripOptions} options
 * @returns {{ stream: TransformStream<Uint8Array, Uint8Array>, getStats: () => MatroskaStripStats }} */
export function createMatroskaStripStream(options) {
  const operations = stripOperations(options);
  return { stream: new TransformStream(operations), getStats: operations.getStats };
}

/** Strip a media response without reading ahead of the consumer.
 * @param {ReadableStream<Uint8Array>} body @param {StripOptions} options */
export function stripMatroskaBody(body, options) {
  return transformMediaBody(body, stripOperations(options));
}

/** Supplying either layout selects a single indexed Cluster.
 * @param {Uint8Array} input
 * @param {Iterable<number>} keepTracks
 * @param {{ preserveOffsets?: boolean }} [options]
 * @returns {{ output: Uint8Array, stats: MatroskaStripStats }} */
export function stripMatroskaClusterBuffer(input, keepTracks, options) {
  const length = options?.preserveOffsets === undefined ? undefined : input.byteLength;
  const stripper = new MatroskaClusterStripper(keepTracks, length, options?.preserveOffsets);
  /** @type {Uint8Array[]} */
  const slices = [];
  const spans = sourceSpans(input, slice => slices.push(slice));
  stripper.push(input, spans.append);
  spans.flush();
  stripper.finish();
  const stats = stripper.stats();
  return { output: slices.length === 1 ? slices[0] : concatUint8Arrays(slices, stats.retainedBytes), stats };
}
