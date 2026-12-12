// @ts-check
// Run from the unpacked distribution on a Linux runner. workerd's Date.now()
// cannot measure a synchronous loop so use the kernel's process CPU counters.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readlinkSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Miniflare } from 'miniflare';
import { bluRayWindow, runWindow } from './cluster-window.mjs';

const ticksPerSecond = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));
assert.ok(Number.isInteger(ticksPerSecond) && ticksPerSecond > 0);
const bytes = bluRayWindow();
const sha256 = createHash('sha256').update(bytes).digest('hex');
const iterations = 4096;
const expected = runWindow(bytes);
assert.ok(bytes.length > 4 * 1024 * 1024);
assert.equal(expected.rawBytes, bytes.length);
assert.equal(expected.retainedBlocks, 96);
assert.equal(expected.strippedBlocks, 32);
assert.equal(expected.emitted, expected.retainedBytes);

const worker = `
  import { bluRayWindow, runWindow } from './cluster-window.mjs';
  const bytes = bluRayWindow();
  export default {
    async fetch(request) {
      const iterations = Number(new URL(request.url).pathname.slice(1));
      let emitted = 0;
      for (let i = 0; i < iterations; i++) {
        const window = runWindow(bytes);
        if (window.retainedBlocks !== 96 || window.strippedBlocks !== 32) throw Error('Block count changed');
        emitted += window.emitted;
      }
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return Response.json({ emitted, sha256: Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') });
    }
  };
`;
const edge = new Miniflare({ cf: false, workers: [{ config: {
  name: 'cluster-cpu', compatibilityDate: '2026-10-01', env: {},
  manifest: { mainModule: 'tests/benchmark.mjs', modules: {
    'tests/benchmark.mjs': { type: 'esm', contents: worker },
    'tests/cluster-window.mjs': { type: 'esm', contents: await readFile(new URL('./cluster-window.mjs', import.meta.url), 'utf8') },
    'src/ebml-strip.mjs': { type: 'esm', contents: await readFile(new URL('../src/ebml-strip.mjs', import.meta.url), 'utf8') },
  } },
} }] });

/** @param {number} count */
async function runWorker(count) {
  const response = await edge.dispatchFetch('https://benchmark.example/' + count);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { emitted: expected.emitted * count, sha256 });
}

try {
  await runWorker(128);
  const children = readFileSync('/proc/self/task/' + process.pid + '/children', 'utf8').trim().split(/\s+/);
  const runtimes = children.filter(pid => pid && basename(readlinkSync('/proc/' + pid + '/exe')).startsWith('workerd'));
  assert.equal(runtimes.length, 1, 'Expected exactly one workerd child');
  function runtimeTicks() {
    const stat = readFileSync('/proc/' + runtimes[0] + '/stat', 'utf8');
    // Fields 14 and 15 after removing pid and the parenthesized process name.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[11]) + Number(fields[12]);
  }
  const start = runtimeTicks();
  await runWorker(iterations);
  const ticks = runtimeTicks() - start;
  assert.ok(ticks > 0, 'No workerd CPU samples');
  const workerdCpuMs = ticks * 1000 / ticksPerSecond / iterations;
  for (let i = 0; i < 128; i++) runWindow(bytes);
  const initial = process.threadCpuUsage();
  let emitted = 0;
  for (let i = 0; i < iterations; i++) emitted += runWindow(bytes).emitted;
  const cpu = process.threadCpuUsage(initial);
  assert.equal(emitted, expected.emitted * iterations);
  const nodeCpuMs = (cpu.user + cpu.system) / (1000 * iterations);
  const report = JSON.stringify({ revision: process.env.GITHUB_SHA, fixtureBytes: bytes.length, sha256,
    iterations, ticksPerSecond, ticks, workerdCpuMs, nodeCpuMs, expected }, null, 2);
  console.log(report);
  if (process.argv[2]) await writeFile(process.argv[2], report + '\n');
  assert.ok(workerdCpuMs < 2 && nodeCpuMs < 2, 'Expected less than 2 ms CPU per Cluster');
} finally {
  await edge.dispose();
}
