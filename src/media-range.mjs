// @ts-check

const byteRequest = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/iu;

const transformHeaders = ['X-Stream-Raw-Bytes', 'X-Stream-Retained-Bytes', 'X-Stream-Stripped-Tracks',
  'X-Stream-Keep-Tracks', 'X-Stream-Window-Range', 'X-Stream-Window-Layout',
  'X-Stream-Source-ETag', 'X-Stream-Source-Last-Modified'];

/** Raw passthroughs may report zero stripped bytes. Other transform metadata
 * means these bytes cannot be addressed as offsets in the original file.
 * @param {Headers} headers */
export function hasMediaTransform(headers) {
  return (headers.get('X-Stream-Stripped-Bytes') ?? '0') !== '0'
    || transformHeaders.some(name => headers.has(name));
}

/** @param {unknown} value */
export function mediaModificationDate(value) {
  if (typeof value !== 'string') return;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) return value;
}

/**
 * @param {string | null | undefined} validator
 * @param {Headers} headers
 */
export function matchesMediaValidator(validator, headers) {
  if (validator == null) return true;
  if (/^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(validator)) return headers.get('ETag') === validator;
  return mediaModificationDate(headers.get('Last-Modified')) === validator;
}

/**
 * A 416 for a satisfiable single range must not signal end of media.
 * @param {string | null} requested
 * @param {Headers} headers
 */
export function confirmsEndOfMedia(requested, headers) {
  const request = byteRequest.exec(requested ?? '');
  const match = /^bytes \*\/(\d+)$/iu.exec(headers.get('Content-Range') ?? '');
  if (!request || !match || !request[1] && !request[2]) return false;
  if (!request[1]) return BigInt(request[2]) === 0n;
  const start = BigInt(request[1]);
  return (!request[2] || BigInt(request[2]) >= start) && start >= BigInt(match[1]);
}

/**
 * Check a single partial response against the original request, before forwarding
 * any headers. A closed file read can be clipped at EOF, a Cluster cannot.
 * @param {string | null | undefined} requested
 * @param {string | null | undefined} validator
 * @param {Headers} headers
 * @param {{ exact?: boolean; requireTotal?: boolean }} [options]
 * @returns {bigint | undefined}
 */
export function mediaRangeLength(requested, validator, headers, { exact, requireTotal } = {}) {
  const request = byteRequest.exec(requested ?? '');
  const actual = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu.exec(headers.get('Content-Range') ?? '');
  if (!request || !actual || !request[1] && !request[2]) return;
  if (!matchesMediaValidator(validator, headers)) return;
  if (/(?:^|,)\s*multipart\//iu.test(headers.get('Content-Type') ?? '')) return;
  if ((headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') return;
  const start = BigInt(actual[1]), end = BigInt(actual[2]);
  const total = actual[3] === '*' ? undefined : BigInt(actual[3]);
  if (end < start || (total === undefined ? requireTotal : total <= end)) return;
  if (request[1]) {
    if (BigInt(request[1]) !== start) return;
    if (request[2]) {
      const last = BigInt(request[2]);
      if (end !== (!exact && total !== undefined && last >= total ? total - 1n : last)) return;
    } else if (total === undefined || end !== total - 1n) return;
  } else {
    if (total === undefined || end !== total - 1n) return;
    const suffix = BigInt(request[2]);
    if (start !== (suffix >= total ? 0n : total - suffix)) return;
  }
  const length = end - start + 1n;
  const declared = headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/u.test(declared) || BigInt(declared) !== length)) return;
  return length;
}

/**
 * Keep chunked transfers bounded to the verified span, with backpressure.
 * @param {ReadableStream<Uint8Array>} body
 * @param {bigint} length
 */
export function exactMediaBody(body, length) {
  let remaining = length;
  /** @type {number | undefined} */
  let last;
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (!chunk.byteLength) return;
      remaining -= BigInt(chunk.byteLength);
      if (remaining < 0n) throw Error('Oversized media range');
      if (remaining) return controller.enqueue(chunk);
      // A receiver can finish a Content-Length response before the next
      // origin read. Commit the last byte only after a clean EOF.
      last = chunk[chunk.byteLength - 1];
      if (chunk.byteLength > 1) controller.enqueue(chunk.subarray(0, -1));
    },
    flush(controller) {
      if (remaining) throw Error('Incomplete media range');
      if (last !== undefined) controller.enqueue(Uint8Array.of(last));
    },
  }));
}
