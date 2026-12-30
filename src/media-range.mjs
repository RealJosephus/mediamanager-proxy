// @ts-check

const byteRequest = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/iu;

/** Transport cleanup must not delay a seek or replace the HTTP result.
 * @param {Response} response */
export function discardResponse(response) {
  void response.body?.cancel().catch(() => undefined);
}

/** Some storage fetchers observe the signal only when establishing a connection.
 * Also dispose of responses arriving after the downstream request has ended.
 * @param {typeof fetch} fetchImpl @param {string | URL} url
 * @param {RequestInit & { signal: AbortSignal }} init @returns {Promise<Response>} */
export async function fetchForRequest(fetchImpl, url, init) {
  const { signal } = init;
  signal.throwIfAborted();
  const pending = fetchImpl(url, init);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    pending.then(response => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discardResponse(response);
      else resolve(response);
    }, error => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

/** Release even a paused response on request abort. Keep only the downstream
 * reader's demand, without an extra prefetched media chunk.
 * @param {ReadableStream<Uint8Array>} body @param {AbortSignal} signal
 * @param {number} [readTimeout] Time allowed for a pending pull to receive data.
 * @param {AbortController} [transport] Owns the final origin request, independently of the caller. */
export function requestBody(body, signal, readTimeout = 0, transport) {
  const reader = body.getReader();
  let closed = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let deadline;
  /** @type {() => void} */
  let abort;
  /** @param {boolean} cancel @param {unknown} [reason] */
  function finish(cancel, reason) {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
    if (cancel) {
      transport?.abort(reason);
      void reader.cancel(reason).catch(() => undefined);
    }
    reader.releaseLock();
  }
  return new ReadableStream({
    start(controller) {
      // The decoder can pause on a prefix while the origin or a transform
      // fails. Surface that failure without asking for another byte.
      void reader.closed?.catch(reason => {
        if (closed) return;
        finish(false);
        transport?.abort(reason);
        controller.error(reason);
      });
      abort = () => {
        finish(true, signal.reason);
        controller.error(signal.reason);
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    },
    async pull(controller) {
      // Start on demand. A paused decoder or slow socket may hold the
      // previous chunk for longer than the entire upstream read budget.
      if (readTimeout) deadline = setTimeout(() => {
        const error = new DOMException('Upstream media read stalled', 'TimeoutError');
        finish(true, error);
        controller.error(error);
      }, readTimeout);
      try {
        for (;;) {
          const next = await reader.read();
          if (closed) return;
          if (next.done) {
            finish(false);
            controller.close();
            return;
          }
          if (!next.value.byteLength) continue;
          controller.enqueue(next.value);
          return;
        }
      } catch (error) {
        if (closed) return;
        finish(false);
        transport?.abort(error);
        controller.error(error);
      } finally { clearTimeout(deadline); }
    },
    cancel(reason) { finish(true, reason); },
  }, { highWaterMark: 0 });
}

/** Apply the same pull deadline on the edge and a server relaying the edge response.
 * @param {ReadableStream<Uint8Array>} body @param {AbortSignal} signal
 * @param {AbortController} [transport] */
export function mediaResponseBody(body, signal, transport) {
  return requestBody(body, signal, 15000, transport);
}

const transformHeaders = ['X-Stream-Raw-Bytes', 'X-Stream-Retained-Bytes', 'X-Stream-Stripped-Tracks',
  'X-Stream-Keep-Tracks', 'X-Stream-Window-Range', 'X-Stream-Window-Layout',
  'X-Stream-Source-ETag', 'X-Stream-Source-Last-Modified'];

/** Raw passthroughs may report zero stripped bytes. Other transform metadata
 * means these bytes cannot be addressed as offsets in the original file.
 * @param {Headers} headers */
export function hasMediaTransform(headers) {
  return !/^0+$/u.test(headers.get('X-Stream-Stripped-Bytes') ?? '0')
    || transformHeaders.some(name => headers.has(name));
}

/** Content-Type is a singleton. Fetch joins duplicates with commas, but
 * quoted parameters such as codecs and multipart boundaries can contain
 * commas and escaped quotes. Missing types are common on object stores.
 * @param {string | null | undefined} type */
export function isAmbiguousMediaType(type) {
  if (type == null) return false;
  const base = /^[!#$%&'*+.^_\x60|~\w-]+\/[!#$%&'*+.^_\x60|~\w-]+[ \t]*/u.exec(type);
  if (!base) return true;
  const parameter = /;[ \t]*(?:[!#$%&'*+.^_\x60|~\w-]+[ \t]*=[ \t]*(?:"(?:[^"\\]|\\.)*"|[!#$%&'*+.^_\x60|~\w-]+)[ \t]*)?/uy;
  parameter.lastIndex = base[0].length;
  while (parameter.lastIndex < type.length) if (!parameter.test(type)) return true;
  return false;
}

/** Some storage endpoints reply to expired links with a login or error page
 * even for a successful HEAD or range. Do not expose it as a media file.
 * @param {string | null | undefined} type */
export function isMediaErrorDocument(type) {
  // Content negotiation metadata can quote other MIME types. Once the
  // grammar proves this is a single field, only its own type matters.
  const field = type?.includes('"') && !isAmbiguousMediaType(type) ? type.split(';', 1)[0] : type;
  return /(?:^|,)\s*(?:(?:application|text)\/(?:[^\s,;/]+\+)?json|text\/(?:html|xml)|application\/(?:xml|xhtml\+xml|problem\+xml))(?=\s*(?:[,;]|$))/iu.test(field ?? '');
}

/** @param {unknown} value */
export function mediaModificationDate(value) {
  if (typeof value !== 'string') return;
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) return value;
}

/**
 * A raw range and a filtered Cluster can be read from separate origins.
 * Verify that the reported version is unambiguous even on the first read.
 * Fetch joins duplicate headers with commas, which are also legal inside
 * an opaque tag and inside a single HTTP date.
 * @param {string | null | undefined} validator
 * @param {Headers} headers
 */
export function matchesMediaValidator(validator, headers) {
  const tag = headers.get('ETag'), modified = headers.get('Last-Modified');
  if (tag !== null && !/^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/u.test(tag)) return false;
  if (modified !== null && !mediaModificationDate(modified)) return false;
  if (validator == null) return true;
  return validator === modified || validator === tag && tag.startsWith('"');
}

/**
 * A 416 for a satisfiable single range must not signal end of media.
 * @param {string | null | undefined} requested
 * @param {Headers} headers
 */
export function confirmsEndOfMedia(requested, headers) {
  const request = byteRequest.exec(requested ?? '');
  const match = /^bytes \*\/(\d+)$/iu.exec(headers.get('Content-Range') ?? '');
  if (!request || !match || !request[1] && !request[2]) return false;
  // A positive suffix covers the whole object when it is shorter than
  // requested. Only an empty object has no byte to return in that case.
  if (!request[1]) return BigInt(request[2]) === 0n || BigInt(match[1]) === 0n;
  const start = BigInt(request[1]);
  return (!request[2] || BigInt(request[2]) >= start) && start >= BigInt(match[1]);
}

/** @param {string | null} requested */
function multipleByteRanges(requested) {
  if (!requested || !/^bytes\s*=/iu.test(requested)) return;
  const spans = requested.slice(requested.indexOf('=') + 1).split(',');
  if (spans.length < 2) return;
  const ranges = [];
  for (const span of spans) {
    const match = byteRequest.exec('bytes=' + span);
    if (!match) return;
    const start = match[1] ? BigInt(match[1]) : undefined;
    const end = match[2] ? BigInt(match[2]) : undefined;
    if (start === undefined ? !end : end !== undefined && end < start) return;
    ranges.push({ start, end });
  }
  return ranges;
}

/** @param {NonNullable<ReturnType<typeof multipleByteRanges>>} ranges @param {bigint | undefined} total */
export function resolvedByteRanges(ranges, total) {
  const spans = [];
  for (const { start, end } of ranges) {
    if (total === undefined) {
      if (start === undefined || end === undefined) return;
      spans.push({ first: start, last: end });
      continue;
    }
    const first = start ?? (end && end < total ? total - end : 0n);
    if (first < total) spans.push({ first, last: start === undefined || end === undefined || end >= total ? total - 1n : end });
  }
  return spans;
}

/** @param {{first: bigint, last: bigint}[]} spans */
export function byteRangeUnion(spans) {
  spans.sort((a, b) => a.first < b.first ? -1 : a.first > b.first ? 1 : 0);
  /** @type {typeof spans} */
  const union = [];
  for (const span of spans) {
    const previous = union.at(-1);
    if (!previous || span.first > previous.last + 1n) union.push({ ...span });
    else if (span.last > previous.last) previous.last = span.last;
  }
  return union;
}

/** Some storage servers return a single part for overlapping ranges or
 * when only one range is satisfiable. Require a known total before clipping
 * or resolving suffixes. Never combine across an unrequested gap.
 * @param {string | null} requested @param {string | null} contentRange */
export function singleByteRange(requested, contentRange) {
  if (!requested?.includes(',')) return requested;
  const size = /^bytes (?:\d+-\d+|\*)\/(\d+)$/iu.exec(contentRange ?? '');
  if (!size) return null;
  const ranges = multipleByteRanges(requested);
  if (!ranges) return null;
  const total = BigInt(size[1]);
  const spans = resolvedByteRanges(ranges, total);
  if (!spans) return null;
  // The caller still checks the returned Content-Range and If-Range. An
  // empty union can only match an unsatisfied response for this exact size.
  if (!spans.length) return 'bytes=' + total + '-';
  const [span, gap] = byteRangeUnion(spans);
  return gap ? null : 'bytes=' + span.first + '-' + span.last;
}

/** A multipart envelope is valid only for a request with multiple byte
 * ranges. A comma in a quoted MIME boundary is part of that boundary.
 * @param {string | null} requested @param {string | null} type */
export function byteRangeEnvelope(requested, type) {
  if (!type) return;
  const start = /^multipart\/byteranges\s*/iu.exec(type);
  if (!start) return;
  const ranges = multipleByteRanges(requested);
  if (!ranges) return;
  // Parse each parameter once. Reject combined Content-Type fields, missing
  // or repeated boundaries, and incomplete quoted values.
  const parameter = /;\s*([!#$%&'*+.^_\x60|~a-zA-Z0-9-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([!#$%&'*+.^_\x60|~a-zA-Z0-9-]+))\s*/uy;
  parameter.lastIndex = start[0].length;
  let boundary;
  while (parameter.lastIndex < type.length) {
    const part = parameter.exec(type);
    if (!part) return;
    if (part[1].toLowerCase() !== 'boundary') continue;
    const value = part[2] === undefined ? part[3] : part[2].replace(/\\(.)/gu, '$1');
    if (boundary || !/^[a-zA-Z0-9'()+_,./:=? -]{1,70}$/u.test(value) || value.endsWith(' ')) return;
    boundary = value;
  }
  if (boundary) return { boundary, ranges };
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
  const type = headers.get('Content-Type');
  if (isAmbiguousMediaType(type) || isMediaErrorDocument(type) || /^multipart\//iu.test(type ?? '')) return;
  if ((headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') return;
  const start = BigInt(actual[1]), end = BigInt(actual[2]);
  const total = actual[3] === '*' ? undefined : BigInt(actual[3]);
  if (end < start || (total === undefined ? requireTotal : total <= end)) return;
  if (request[1]) {
    if (BigInt(request[1]) !== start) return;
    if (request[2]) {
      const last = BigInt(request[2]);
      if (end !== (!exact && total !== undefined && last >= total ? total - 1n : last)) return;
    } else {
      // Some storage services cap open-ended resumes. Only an If-Range
      // match and a known file size let the reader request the next span.
      if (total === undefined || (exact || validator == null) && end !== total - 1n) return;
    }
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

/** A pipeThrough writer can ask for more origin bytes before the client
 * requests any output. Drive synchronous transforms from a downstream pull
 * and read through dropped chunks only until that pull produces data.
 * @param {ReadableStream<Uint8Array>} body
 * @param {{transform(chunk: Uint8Array, output: {enqueue(bytes: Uint8Array): void}): void,
 *   flush(output: {enqueue(bytes: Uint8Array): void}): void}} transform
 * @returns {ReadableStream<Uint8Array>} */
export function transformMediaBody(body, transform) {
  const reader = body.getReader();
  let closed = false;
  /** @param {boolean} cancel @param {unknown} [reason] */
  function finish(cancel, reason) {
    if (closed) return;
    closed = true;
    if (cancel) void reader.cancel(reason).catch(() => undefined);
    reader.releaseLock();
  }
  return new ReadableStream({
    start(controller) {
      // Propagate an asynchronous storage error through every paused layer.
      // Normal EOF still needs a pull to flush and validate the final bytes.
      void reader.closed?.catch(reason => {
        if (closed) return;
        finish(false);
        controller.error(reason);
      });
    },
    async pull(controller) {
      let produced = false;
      const output = {
        /** @param {Uint8Array} bytes */
        enqueue(bytes) {
          if (!bytes.byteLength) return;
          produced = true;
          controller.enqueue(bytes);
        },
      };
      try {
        while (!produced && !closed) {
          const next = await reader.read();
          if (closed) return;
          if (next.done) {
            transform.flush(output);
            finish(false);
            controller.close();
            return;
          }
          if (next.value.byteLength) transform.transform(next.value, output);
        }
      } catch (reason) {
        if (closed) return;
        finish(true, reason);
        controller.error(reason);
      }
    },
    cancel(reason) { finish(true, reason); },
  }, { highWaterMark: 0 });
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
  return transformMediaBody(body, {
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
  });
}
