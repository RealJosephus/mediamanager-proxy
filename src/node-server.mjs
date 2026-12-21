#!/usr/bin/env node
// @ts-check

import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createProxyFetchHandler } from './proxy-handler.mjs';

/**
 * Bind the WinterCG handler to node:http on Node.js and Bun. This adapter can
 * stream a verified Content-Length without buffering an entire range.
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   env?: import('./proxy-handler.mjs').ProxyEnv,
 * }} [options]
 */
export function createNodeProxyServer(options = {}) {
  const handler = createProxyFetchHandler();
  const resolveEnv = () => options.env ?? {
    PROXY_SIGNING_SECRET: process.env.PROXY_SIGNING_SECRET ?? '',
    PROXY_SEALING_SECRET: process.env.PROXY_SEALING_SECRET,
    CLIENT_PROXY_PUBLIC_URL: process.env.CLIENT_PROXY_PUBLIC_URL,
    CLIENT_PROXY_PROFILES: process.env.CLIENT_PROXY_PROFILES,
    ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS ?? '*',
    ALLOW_PRIVATE_UPSTREAM: process.env.ALLOW_PRIVATE_UPSTREAM ?? 'false',
  };

  return createServer(async (req, res) => {
    const abort = new AbortController();
    req.on('aborted', () => abort.abort());
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });

    try {
      const hostHeader = req.headers.host ?? '127.0.0.1';
      const url = new URL(req.url ?? '/', `http://${hostHeader}`);
      const headers = new Headers();
      for (const [key, val] of Object.entries(req.headers)) {
        if (Array.isArray(val)) {
          for (const item of val) headers.append(key, item);
        } else if (typeof val === 'string') {
          headers.set(key, val);
        }
      }

      const init = {
        method: req.method ?? 'GET',
        headers,
        signal: abort.signal,
        ...(req.method === 'POST' ? { body: /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(req)), duplex: 'half' } : {}),
      };
      const webReq = new Request(url.href, init);

      const webRes = await handler(webReq, resolveEnv());
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (!webRes.body || req.method === 'HEAD' || abort.signal.aborted) {
        await webRes.body?.cancel();
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(/** @type {import('node:stream/web').ReadableStream} */ (webRes.body));
      // Aborting fetch alone cannot release a buffered or transformed response.
      // Cancel its reader on disconnect, including a seek while the pipe is paused.
      await pipeline(nodeStream, res, { signal: abort.signal });
    } catch {
      if (res.destroyed || abort.signal.aborted) return;
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end('Internal Proxy Error');
      } else {
        res.destroy();
      }
    }
  });
}

if (import.meta.main) {
  const host = process.env.HOST ?? '0.0.0.0';
  const port = Number(process.env.PORT ?? '8787');
  const server = createNodeProxyServer();
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    const runtime = 'bun' in process.versions ? 'bun' : 'node';
    const hostname = host.includes(':') ? '[' + host + ']' : host;
    process.stdout.write(`MediaManager Proxy (${runtime}) listening on http://${hostname}:${actualPort}\n`);
  });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      server.close(() => process.exit(0));
    });
  }
}
