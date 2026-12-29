// @ts-check

import { byteRangeUnion, hasMediaTransform, mediaRangeLength, resolvedByteRanges, transformMediaBody } from './media-range.mjs';

/** @typedef {NonNullable<ReturnType<typeof import('./media-range.mjs').byteRangeEnvelope>>} Envelope */
/** @typedef {{first: bigint, last: bigint}} Span */

/** A server can combine overlapping reads, but cannot repeat a byte more
 * often than requested. A union alone loses this information. Sweep the
 * part boundaries without keeping media or expanding individual bytes.
 * @param {Span[]} requested @param {Span[]} received */
function verifyCoverage(requested, received) {
  const edges = [];
  for (const { first, last } of requested) {
    edges.push({ at: first, requested: 1, received: 0 }, { at: last + 1n, requested: -1, received: 0 });
  }
  for (const { first, last } of received) {
    edges.push({ at: first, requested: 0, received: 1 }, { at: last + 1n, requested: 0, received: -1 });
  }
  edges.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
  let allowed = 0, actual = 0;
  for (let i = 0; i < edges.length;) {
    const position = edges[i].at;
    do {
      const edge = edges[i++];
      allowed += edge.requested;
      actual += edge.received;
    } while (i < edges.length && edges[i].at === position);
    if (actual > allowed) throw Error('Repeated multipart media bytes.');
    if (allowed && !actual) throw Error('Incomplete multipart byte ranges.');
  }
}

/** Parts may arrive out of order or coalesced. Check each one before
 * releasing its bytes, then compare the coverage at the closing delimiter.
 * @param {Envelope['ranges']} ranges @param {Headers} source */
function coverage(ranges, source) {
  /** @type {Span[]} */
  const received = [];
  /** @type {Span[]} */
  let requested = [];
  /** @type {Span[] | undefined} */
  let expected;
  /** @type {bigint | undefined} */
  let total;
  let budget = 0n, bytes = 0n;
  const version = new Headers(source);
  return {
    /** @param {Headers} headers */
    part(headers) {
      const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu.exec(headers.get('Content-Range') ?? '');
      if (!range) throw Error('Missing multipart byte range.');
      const length = mediaRangeLength('bytes=' + range[1] + '-' + range[2], null, headers, { exact: true });
      if (!length || hasMediaTransform(headers) || !/^(binary|8bit)$/iu.test(headers.get('Content-Transfer-Encoding') ?? 'binary')) {
        throw Error('Invalid multipart media representation.');
      }
      for (const name of ['ETag', 'Last-Modified']) {
        const value = headers.get(name);
        if (value === null) continue;
        if (version.has(name) && version.get(name) !== value) throw Error('Changed multipart media version.');
        version.set(name, value);
      }
      if (range[3] !== '*') {
        const size = BigInt(range[3]);
        if (total !== undefined && total !== size) throw Error('Changed multipart media size.');
        if (total === undefined) {
          if (received.some(span => span.last >= size)) throw Error('Multipart range exceeds media size.');
          total = size;
          expected = undefined;
        }
      }
      if (!expected) {
        const spans = resolvedByteRanges(ranges, total);
        if (!spans) throw Error('Missing multipart media size.');
        requested = spans;
        budget = spans.reduce((sum, span) => sum + span.last - span.first + 1n, 0n);
        expected = byteRangeUnion(spans);
      }
      const first = BigInt(range[1]), last = BigInt(range[2]);
      let low = 0, high = expected.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (expected[middle].last < first) low = middle + 1;
        else high = middle;
      }
      const span = expected[low];
      if (received.length >= requested.length || !span || first < span.first || last > span.last || bytes + length > budget) {
        throw Error('Unexpected multipart byte range.');
      }
      bytes += length;
      received.push({ first, last });
      return length;
    },
    finish() {
      if (!expected) throw Error('Incomplete multipart byte ranges.');
      verifyCoverage(requested, received);
    },
  };
}

/** Hold only the MIME framing. Skip binary media by the verified byte
 * count, without decoding it or searching for a boundary inside a frame.
 * @param {ReadableStream<Uint8Array>} body @param {Envelope} envelope @param {Headers} source */
export function multipartMediaBody(body, envelope, source) {
  const parts = coverage(envelope.ranges, source);
  const boundary = '--' + envelope.boundary;
  const framing = new Uint8Array(16 * 1024);
  let used = 0, line = 0, remaining = 0n;
  let state = 'preamble';
  let headers = new Headers();

  /** @param {string} value */
  function delimiter(value) {
    const marker = value.trimEnd();
    if (/[^\t ]/u.test(value.slice(marker.length))) throw Error('Invalid multipart delimiter padding.');
    if (marker === boundary) {
      state = 'headers';
      headers = new Headers();
    } else if (marker === boundary + '--') {
      parts.finish();
      state = 'epilogue';
    } else if (state !== 'preamble') throw Error('Invalid multipart boundary.');
  }

  return transformMediaBody(body, {
    transform(chunk, output) {
      let at = 0;
      while (at < chunk.length) {
        if (remaining) {
          const length = Math.min(chunk.length - at, Number(remaining));
          output.enqueue(chunk.subarray(at, at + length));
          at += length;
          remaining -= BigInt(length);
          continue;
        }
        if (used === framing.length) throw Error('Multipart framing exceeded its budget.');
        const byte = framing[used++] = chunk[at++];
        if (state === 'epilogue' || byte !== 10) continue;
        if (used - line < 2 || framing[used - 2] !== 13) throw Error('Invalid multipart line ending.');
        const value = String.fromCharCode(...framing.subarray(line, used - 2));
        line = used;
        if (state === 'separator') {
          if (value) throw Error('Oversized multipart byte range.');
          state = 'boundary';
        } else if (state !== 'headers') delimiter(value);
        else if (value) {
          const colon = value.indexOf(':');
          if (colon < 1 || /[\x00-\x08\x0a-\x1f\x7f]/u.test(value)) throw Error('Invalid multipart header.');
          headers.append(value.slice(0, colon), value.slice(colon + 1));
        } else {
          remaining = parts.part(headers);
          output.enqueue(framing.slice(0, used));
          line = used = 0;
          state = 'separator';
        }
      }
    },
    flush(output) {
      // The final CRLF is optional. Do not release the closing delimiter
      // until the transport and every part have completed successfully.
      if (state === 'boundary' && framing[used - 1] !== 13) delimiter(String.fromCharCode(...framing.subarray(line, used)));
      if (state !== 'epilogue') throw Error('Incomplete multipart media response.');
      output.enqueue(framing.subarray(0, used));
    },
  });
}
