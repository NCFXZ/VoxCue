import assert from 'node:assert/strict';
import { sileroModel, sileroLicense } from '../../../shared/scripts/silero-assets.mjs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createReadStream, realpathSync, lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { open, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gunzipSync, inflateRawSync } from 'node:zlib';
import { spawnTestProcess } from '../../../shared/test/scripts/test-workspace.mjs';
import { checkPackagedRenderer } from './packaged-renderer-check.mjs';
import { checkWorkerModuleClosure } from './worker-module-closure.mjs';

assert.equal(process.platform, 'win32');
process.env.ELECTRON_BUILDER_CACHE = path.resolve('.cache/electron-builder');
const require = createRequire(import.meta.url);
const { getPath7za } = require('app-builder-lib/out/toolsets/7zip.js');
const yaml = createRequire(require.resolve('electron-updater/package.json'))('js-yaml');
const sevenZip = await getPath7za();
const version = JSON.parse(await readFile('package.json', 'utf8')).version;
const name = `VoxCue-Setup-${version}-x64.exe`;
const testRelease = process.argv
  .find((arg) => arg.startsWith('--test-release='))
  ?.slice('--test-release='.length);
if (testRelease) {
  const directory = path.resolve(testRelease);
  assert.equal(path.dirname(directory), realpathSync(os.tmpdir()));
  assert.ok(path.basename(directory).startsWith('voxcue-test-run-'));
  assert.equal(lstatSync(directory).isSymbolicLink(), false);
  assert.equal(realpathSync(directory), directory);
  const owner = JSON.parse(readFileSync(path.join(directory, '.voxcue-test-owner.json'), 'utf8'));
  assert.equal(owner.kind, 'voxcue-test-run-');
  assert.ok(Number.isSafeInteger(owner.pid) && owner.pid > 0);
  process.kill(owner.pid, 0);
}
const output = testRelease
  ? path.join(testRelease, 'installer')
  : path.resolve('release/installer');
const installer = path.join(output, name);
const stage = testRelease
  ? path.join(testRelease, 'platform-layout-portable/VoxCue-win32-x64')
  : path.resolve('release/installer-stage/VoxCue-win32-x64');
const { releaseRepository } = require('../../dist-electron/shared/electron/contracts/releaseRepository.js');
const feed = yaml.load(await readFile(path.join(stage, 'resources/app-update.yml'), 'utf8'));
assert.equal(feed.provider, 'github');
assert.equal(`${feed.owner}/${feed.repo}`, releaseRepository);
assert.equal(feed.private, false);
const manifest = yaml.load(await readFile(path.join(output, 'latest.yml'), 'utf8'));
await checkPackagedRenderer(path.join(stage, 'resources/app.asar'));
assert.equal(manifest.version, version);
assert.equal(manifest.path, name);
const binary = manifest.files.find((file) => file.url === name);
assert.ok(binary);
assert.equal(binary.size, (await stat(installer)).size);
const { signedWindowsUpdate } = require('../../dist-electron/shared/electron/backend/updates/windowsManifest.js');
const { publicKey } = JSON.parse(await readFile('update-public-key.json', 'utf8'));
signedWindowsUpdate(manifest, {
  version, tag: 'v' + version, publishedAt: Date.parse(manifest.releaseDate),
  manifest: 'latest.yml', binary: { name, size: binary.size },
}, publicKey);
async function hashFile(file, algorithm = 'sha256', encoding = 'hex') {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}
const sha512 = await hashFile(installer, 'sha512', 'base64');
assert.equal(binary.sha512, sha512);
assert.equal(manifest.sha512, sha512);
const blockmapBytes = await readFile(installer + '.blockmap');
const blockmap = JSON.parse(
  (blockmapBytes[0] === 0x1f && blockmapBytes[1] === 0x8b
    ? gunzipSync(blockmapBytes)
    : inflateRawSync(blockmapBytes)
  ).toString('utf8'),
);
assert.ok(blockmap.files.length > 0);
assert.ok(
  blockmap.files.every(
    (file) => file.sizes.length > 0 && file.sizes.length === file.checksums.length,
  ),
);
async function run(args, consume) {
  const child = spawnTestProcess(sevenZip, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let output = '',
    error = '';
  child.stdout.on('data', consume ?? ((data) => (output += data)));
  child.stderr.on('data', (data) => (error += data));
  const timer = setTimeout(() => child.kill(), 180000);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => clearTimeout(timer));
  assert.equal(code, 0, error || output);
  return output;
}
await run(['t', '-bd', installer]);
const listing = await run(['l', '-slt', installer]);
const files = new Set([...listing.matchAll(/^Path = (.+)\r?$/gm)].map(([, name]) => name.trim().replaceAll('\\', '/')));
checkWorkerModuleClosure((file) => files.has('resources/app.asar.unpacked/' + file));
// Builder's bundled 7za detects the embedded 7z stream directly inside NSIS.
assert.match(listing, /^Type = 7z\r?$/m);
assert.ok(Number(listing.match(/^Offset = (\d+)\r?$/m)?.[1]) > 0);
const header = Buffer.alloc(4096);
const handle = await open(installer, 'r');
try {
  await handle.read(header, 0, header.length, 0);
} finally {
  await handle.close();
}
assert.equal(header.toString('ascii', 0, 2), 'MZ');
assert.equal(
  header.toString('ascii', header.readUInt32LE(0x3c), header.readUInt32LE(0x3c) + 4),
  'PE\0\0',
);
for (const file of [
  'VoxCue.exe',
  'resources/app.asar',
  'resources/app-update.yml',
  'resources/app.asar.unpacked/dist-electron/shared/electron/backend/cancellable.js',
  'resources/app.asar.unpacked/dist-electron/shared/electron/backend/atomicFile.js',
  'resources/licenses/LICENSE',
  'resources/licenses/THIRD_PARTY_NOTICES.md',
  'resources/licenses/' + sileroLicense.name,
  'resources/voxcue-components.json',
  'resources/native/VoxCue.Audio.exe',
  'resources/native/' + sileroModel.name,
  'resources/native/VoxCue.Screenshot.exe',
  'resources/native/VoxCue.WindowMotion.exe',
  'resources/native/VoxCue.ApiKeyPrompt.exe',
]) {
  const hash = createHash('sha256');
  let bytes = 0;
  assert.ok(listing.includes('Path = ' + file.replaceAll('/', '\\') + '\r\n'));
  await run(['e', '-so', '-bd', installer, file.replaceAll('/', '\\')], (data) => {
    hash.update(data);
    bytes += data.length;
  });
  assert.equal(bytes, (await stat(path.join(stage, file))).size, file + ' payload size');
  const silero = [sileroModel, sileroLicense].find((asset) => path.basename(file) === asset.name);
  if (silero) {
    assert.equal(bytes, silero.bytes, file);
    assert.equal(hash.digest('hex'), silero.sha256, file);
    continue;
  }
  const reference = file.startsWith('resources/licenses/')
    ? path.join('..', path.basename(file))
    : path.join(stage, file);
  assert.equal(hash.digest('hex'), await hashFile(reference), file + ' payload hash');
}
console.log(
  JSON.stringify({
    status: 'passed',
    version,
    installerSha256: await hashFile(installer),
    manifestSignature: true,
    manifestSha512: true,
    blockmap: true,
    nsisPayloadIntegrity: true,
    executableAndResourcesMatchStage: true,
    installed: false,
  }),
);
