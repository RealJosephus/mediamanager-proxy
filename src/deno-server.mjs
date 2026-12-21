// @ts-check

import { createProxyFetchHandler } from './proxy-handler.mjs';

/** @typedef {(request: Request) => Promise<Response>} FetchHandler */
/** @typedef {{ hostname: string, port: number }} Address */
/** @typedef {{
 *   env: { get(name: string): string | undefined },
 *   serve(options: Address & { onListen(address: Address): void }, handler: FetchHandler): unknown
 * }} DenoRuntime */

// Use the runtime's Fetch listener directly, including its disconnect signal
// and response stream. Keep server binding and environment access out of the
// Worker module graph and the shared request handler.
const { Deno } = /** @type {typeof globalThis & { Deno: DenoRuntime }} */ (globalThis);

/** @param {string} name */
const read = name => Deno.env.get(name);
const hostname = read('HOST') ?? '0.0.0.0';
const configuredPort = read('PORT') ?? '8787';
if (!/^\d{1,5}$/u.test(configuredPort) || Number(configuredPort) > 65535) throw new Error('Invalid proxy port.');
const port = Number(configuredPort);
const env = {
  PROXY_SIGNING_SECRET: read('PROXY_SIGNING_SECRET') ?? '',
  PROXY_SEALING_SECRET: read('PROXY_SEALING_SECRET'),
  CLIENT_PROXY_PUBLIC_URL: read('CLIENT_PROXY_PUBLIC_URL'),
  CLIENT_PROXY_PROFILES: read('CLIENT_PROXY_PROFILES'),
  ALLOWED_ORIGINS: read('ALLOWED_ORIGINS') ?? '*',
  ALLOW_PRIVATE_UPSTREAM: read('ALLOW_PRIVATE_UPSTREAM') ?? 'false',
};

const handle = createProxyFetchHandler();
/** @type {FetchHandler} */
async function respond(request) {
  try { return await handle(request, env); }
  catch { return new Response('Internal Proxy Error', { status: 500, headers: { 'Cache-Control': 'no-store' } }); }
}

/** @param {Address} address */
function listening(address) {
  const host = address.hostname.includes(':') ? '[' + address.hostname + ']' : address.hostname;
  console.log('MediaManager Proxy (deno) listening on http://' + host + ':' + address.port);
}

Deno.serve({ hostname, port, onListen: listening }, respond);
