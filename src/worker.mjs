// @ts-check

import { createProxyFetchHandler } from './proxy-handler.mjs';

const handler = createProxyFetchHandler();

/**
 * Cloudflare Workers / WinterCG edge runtime default export.
 */
export default {
  /**
   * @param {Request} request
   * @param {import('./proxy-handler.mjs').ProxyEnv} env
   */
  async fetch(request, env) {
    const result = await handler(request, env);
    // workerd derives the framing from the stream and ignores a manually
    // supplied Content-Length. Keep arbitrary-size offsets in the shared
    // verifier and adapt only representable, known lengths here.
    const { FixedLengthStream } = /** @type {typeof globalThis & {
      FixedLengthStream?: new (length: number) => ReadableWritablePair<Uint8Array, Uint8Array>
    }} */ (globalThis);
    const length = result.headers.get('Content-Length');
    if (result.body && FixedLengthStream && length !== null && Number.isSafeInteger(Number(length))) {
      return new Response(result.body.pipeThrough(new FixedLengthStream(Number(length))), result);
    }
    return result;
  },
};
