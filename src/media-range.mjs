// @ts-check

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
  const request = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/iu.exec(requested ?? '');
  const actual = /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu.exec(headers.get('Content-Range') ?? '');
  if (!request || !actual || !request[1] && !request[2]) return;
  if (validator && (validator.startsWith('W/') ||
    validator.startsWith('"') && headers.get('ETag') !== validator)) return;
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
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      remaining -= BigInt(chunk.byteLength);
      if (remaining < 0n) throw Error('Oversized media range');
      controller.enqueue(chunk);
    },
    flush() { if (remaining) throw Error('Incomplete media range'); },
  }));
}
