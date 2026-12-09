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
  fetch(request, env) {
    return handler(request, env);
  },
};
