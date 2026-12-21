import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const repository = 'https://github.com/RealJosephus/mediamanager-proxy';
const manifestName = 'build-manifest.json';
const noticesName = 'THIRD-PARTY-NOTICES.txt';
const runtimePaths = ['src', 'package.json', 'package-lock.json', 'LICENSE', 'README.md', 'wrangler.toml'];

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function record(root, file) {
  return { file, sha256: await digest(join(root, file)) };
}

async function writeManifest(root, manifest) {
  await writeFile(join(root, manifestName), JSON.stringify(manifest, null, 2) + '\n');
}

async function runtimeMetadata(root, revision, container) {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const worker = await readFile(join(root, 'wrangler.toml'), 'utf8');
  const compatibilityDate = /^compatibility_date\s*=\s*"([\d-]+)"/m.exec(worker)?.[1];
  if (!compatibilityDate || Object.keys(pkg.dependencies ?? {}).length)
    throw new Error('Review Worker compatibility and bundled dependency licenses before packaging');
  let notices = pkg.name + ' ' + pkg.version + '\nLicense: ' + pkg.license + '\nSource: ' + repository
    + '\n\nThe Node, Bun, Deno and Worker entry points use platform APIs and ship no third-party JavaScript dependencies.\n\n'
    + await readFile(join(root, 'LICENSE'), 'utf8');
  let environment;
  if (container) {
    const dockerfile = await readFile('Dockerfile', 'utf8');
    const base = /^FROM (node:([\d.]+)-alpine@sha256:[a-f0-9]{64}) AS base$/m.exec(dockerfile);
    const license = 'tools/third-party/node-LICENSE.txt';
    const { image, revision: nodeRevision, licenseSha256: nodeLicenseSha256 } =
      JSON.parse(await readFile('tools/third-party/node.json', 'utf8'));
    if (!base || base[1] !== image || base[2] !== process.versions.node || !/^[0-9a-f]{40}$/.test(nodeRevision)
      || await digest(license) !== nodeLicenseSha256)
      throw new Error('Container runtime or its upstream license differs from the release pin');
    environment = { image: base[1], node: { repository: 'https://github.com/nodejs/node', revision: nodeRevision,
      version: process.versions.node, licenseSha256: nodeLicenseSha256 } };
    notices += '\n\nContainer base: ' + base[1] + '\nNode.js ' + process.versions.node + ' and bundled dependencies\n'
      + environment.node.repository + '/tree/' + nodeRevision + '\n\n' + await readFile(license, 'utf8');
  }
  await writeFile(join(root, noticesName), notices);
  const modules = await readdir(join(root, 'src'), { recursive: true, withFileTypes: true });
  const files = modules.filter(entry => entry.isFile()).map(entry => {
    const path = join(entry.parentPath, entry.name).slice(root.length + 1);
    return path.replaceAll('\\', '/');
  });
  files.push(...runtimePaths.filter(path => path !== 'src'), noticesName);
  const manifest = { formatVersion: 1, name: pkg.name, version: pkg.version, license: pkg.license,
    source: { repository, revision },
    entryPoints: { node: 'src/node-server.mjs', bun: 'src/node-server.mjs', deno: 'src/deno-server.mjs', worker: 'src/worker.mjs' },
    engines: { node: pkg.engines.node, workerCompatibilityDate: compatibilityDate }, container: environment,
    files: await Promise.all(files.sort().map(file => record(root, file))) };
  await writeManifest(root, manifest);
  return manifest;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

async function release(destination, image, imageId) {
  const revision = git('rev-parse', '--verify', 'HEAD^{commit}');
  const work = await mkdtemp(join(tmpdir(), 'mediamanager-proxy-release-'));
  try {
    await mkdir(destination, { recursive: true });
    const archive = join(work, 'runtime.tar');
    git('archive', '--format=tar', '-o', archive, revision, '--', ...runtimePaths);
    execFileSync('tar', ['-xf', archive, '-C', work]);
    const runtime = await runtimeMetadata(work, revision, false);
    const stem = 'mediamanager-proxy-' + runtime.version;
    const sourceFile = stem + '-source.tar.gz';
    const runtimeFile = stem + '.tgz';
    git('archive', '--format=tar.gz', '--prefix=' + stem + '/', '-o', join(destination, sourceFile), revision);
    git('archive', '--format=tar.gz', '--prefix=package/', '--add-file=' + join(work, manifestName),
      '--add-file=' + join(work, noticesName), '-o', join(destination, runtimeFile), revision, '--', ...runtimePaths);
    const artifacts = [await record(destination, sourceFile), await record(destination, runtimeFile)];
    let container;
    if (image) {
      if (!/^sha256:[\da-f]{64}$/.test(imageId ?? '') || resolve(image) !== join(destination, basename(image)))
        throw new Error('Expected the saved image inside the release directory and its Docker image ID');
      artifacts.push(await record(destination, basename(image)));
      const metadata = JSON.parse(execFileSync('docker', ['run', '--rm', imageId, 'cat', '/app/' + manifestName], { encoding: 'utf8' }));
      if (metadata.source.revision !== revision || !metadata.container) throw new Error('Container source does not match release');
      container = { ...metadata.container, file: basename(image), id: imageId };
      await writeFile(join(destination, noticesName), execFileSync('docker', ['run', '--rm', imageId, 'cat', '/app/' + noticesName]));
    } else await copyFile(join(work, noticesName), join(destination, noticesName));
    await writeManifest(destination, { formatVersion: 1, name: runtime.name, version: runtime.version, license: runtime.license,
      source: { ...runtime.source, archive: sourceFile }, engines: runtime.engines, container,
      artifacts: [...artifacts, await record(destination, noticesName)] });
  } finally { await rm(work, { recursive: true, force: true }); }
}

const [action, directory, image, imageId] = process.argv.slice(2);
if (action === 'container' && directory) {
  const revision = process.env.SOURCE_REVISION || null;
  if (revision !== null && !/^[\da-f]{40}$/.test(revision)) throw new Error('Invalid source revision');
  await runtimeMetadata(resolve(directory), revision, true);
} else if (action === 'release' && directory) await release(resolve(directory), image, imageId);
else throw new Error('Usage: package-release.mjs container DIRECTORY | release DIRECTORY [IMAGE_ARCHIVE IMAGE_ID]');
