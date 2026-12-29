// @ts-check

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { workerModules } from './worker-modules.mjs';
import { exerciseWorker } from './wintercg-runtime.mjs';

test('proxy core and Cloudflare Worker entry execute in a strict WinterCG sandbox without Node globals and support per-window dynamic track switching', async () => {
  // Verify zero Node-specific identifiers (`Buffer`, `process.`, `node:`) exist in WinterCG core modules
  for (const { name: rel, contents: code } of await workerModules()) {
    assert.equal(/\b(?:Buffer|process)\b|from\s+['"]node:/.test(code), false, `Node global leaked into WinterCG module ${rel}`);
  }

  // Keep the module loader flag local to the sandbox. Repeat the same
  // requests with the ordinary ESM loader to check both entry paths.
  const { stdout } = await promisify(execFile)(process.execPath, ['--experimental-vm-modules',
    fileURLToPath(new URL('./wintercg-runtime.mjs', import.meta.url))]);
  assert.equal(stdout, 'Worker exercised in isolation');
  await exerciseWorker((await import('../src/worker.mjs')).default);
});
