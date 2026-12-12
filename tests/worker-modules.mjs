// @ts-check

import { readdir, readFile } from 'node:fs/promises';

// Use the same portable source set for workerd and the Node-global isolation check.
export async function workerModules() {
  const root = new URL('../src/', import.meta.url);
  const names = (await readdir(root)).filter(name => name.endsWith('.mjs') && name !== 'node-server.mjs');
  return Promise.all(names.map(async name => ({
    name, contents: await readFile(new URL(name, root), 'utf8'),
  })));
}
