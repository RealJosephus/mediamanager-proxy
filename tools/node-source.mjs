// Keep the Docker runtime, release notice and complete upstream license together.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const file = new URL('./third-party/node.json', import.meta.url);
const notice = new URL('./third-party/node-LICENSE.txt', import.meta.url);
const docker = new URL('../Dockerfile', import.meta.url);
const pin = JSON.parse(await readFile(file, 'utf8'));
const dockerfile = await readFile(docker, 'utf8');
const digest = data => createHash('sha256').update(data).digest('hex');
const [action, source, base, expected] = process.argv.slice(2);
if (!['check', 'preview', 'update'].includes(action) || (action === 'check' ? source : !source || !base)) {
  throw Error('Use check, preview COMMIT IMAGE or update COMMIT IMAGE LICENSE_SHA256');
}
const revision = source ?? pin.revision;
const image = base ?? pin.image;
const version = /^node:(\d+\.\d+\.\d+)-alpine@sha256:[0-9a-f]{64}$/.exec(image)?.[1];
if (!version || !/^[0-9a-f]{40}$/.test(revision)) throw Error('Expected an immutable Node commit and Alpine image digest');
if (dockerfile.split(/\r?\n/, 1)[0] !== 'FROM ' + pin.image + ' AS base') throw Error('Docker base differs from node.json');

async function upstream(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch('https://raw.githubusercontent.com/nodejs/node/' + revision + '/' + path,
        { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw Error(path + ' returned HTTP ' + response.status);
      return Buffer.from(await response.arrayBuffer());
    } catch (reason) {
      if (attempt === 2) throw reason;
      await wait(1000 * (attempt + 1));
    }
  }
}

const [header, license] = await Promise.all([upstream('src/node_version.h'), upstream('LICENSE')]);
const parts = [...header.toString().matchAll(/^\s*#\s*define\s+NODE_(MAJOR|MINOR|PATCH)_VERSION\s+(\d+)\b/gm)];
const defined = Object.fromEntries(parts.map(([, k, v]) => [k, v]));
const tag = [defined.MAJOR, defined.MINOR, defined.PATCH].join('.');
if (tag !== version) throw Error('Node commit reports ' + tag + ' but image uses ' + version);
const licenseSha256 = digest(license);
console.log('Node ' + tag + ' at ' + revision + '\nLicense SHA-256 ' + licenseSha256);
if (action === 'check') {
  if (pin.licenseSha256 !== licenseSha256 || !(await readFile(notice)).equals(license))
    throw Error('Vendored Node license differs from the upstream commit');
} else if (action === 'update') {
  if (expected !== licenseSha256) throw Error('Review the license digest from preview before updating');
  if (digest(await readFile(notice)) !== pin.licenseSha256) throw Error('Unrecorded Node license edits');
  await writeFile(notice, license);
  await writeFile(docker, dockerfile.replace(pin.image, image));
  await writeFile(file, JSON.stringify({ image, revision, licenseSha256 }, null, 2) + '\n');
}
