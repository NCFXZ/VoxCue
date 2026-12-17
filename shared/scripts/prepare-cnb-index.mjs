import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import workspace from './workspace.mjs';
import { assertFormalCnbVersion, validateHistory, verifyBlockmap, verifyMacManifest, verifyWindowsManifest } from './cnb-validation.mjs';

// No credentials or mutations: publish this file only after the mirror job
// succeeds. Existing platform entries remain until their replacement is complete.
const require = workspace.platformRequire;
const backend = path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend');
const { releaseCandidates, compareVersions, manifestFile, macDeltaFile } = require(
  path.join(backend, 'updates/releases.js'),
);
const { cnbReleaseIndex, downloadUrl, readPublicText, releaseRepository } = require(
  path.join(backend, 'downloads.js'),
);
const yaml = createRequire(require.resolve('electron-updater/package.json'))('js-yaml');
const tag = process.argv.find((arg) => arg.startsWith('--tag='))?.slice(6);
assert.ok(
  tag && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/.test(tag),
  'Required: --tag=v<stable version>',
);
const signal = AbortSignal.timeout(60 * 60 * 1000);
const text = (url, limit) => readPublicText(fetch, new URL(url), signal, limit);
async function verifyMirroredFile(name, size, algorithm, digest, encoding) {
  const response = await fetch(downloadUrl('cnb', tag, name), { credentials: 'omit', signal });
  assert.ok(response.ok && response.body, 'Mirror attachment missing: ' + name);
  let bytes = 0;
  const hash = createHash(algorithm);
  for await (const chunk of response.body) {
    bytes += chunk.length;
    assert.ok(bytes <= size, 'Oversized mirror attachment: ' + name);
    hash.update(chunk);
  }
  assert.equal(bytes, size, 'Incomplete mirror attachment: ' + name);
  assert.equal(hash.digest(encoding), digest, 'Mirror attachment checksum differs: ' + name);
}
// The published index contains historical versions. A missing response must
// never turn an incremental release into a new single-version index.
const index = JSON.parse(await text(cnbReleaseIndex, 2 * 1024 * 1024));
const history = validateHistory(index, releaseCandidates, compareVersions);
async function publicRelease(releaseTag) {
  const value = JSON.parse(await text(
    `https://api.github.com/repos/${releaseRepository}/releases/tags/${encodeURIComponent(releaseTag)}`,
    8 * 1024 * 1024,
  ));
  assert.equal(value.tag_name, releaseTag, 'The public release does not match the requested tag');
  return value;
}
const release = await publicRelease(tag);
async function checkMap(releaseTag, asset) {
  asset.digest = await verifyBlockmap(asset, (source, name) =>
    fetch(downloadUrl(source, releaseTag, name), { credentials: 'omit', signal }),
    () => releaseTag === tag ? release : publicRelease(releaseTag));
}
const ready = new Map();
for (const target of ['windows-x64', 'macos-arm64']) {
  const candidates = releaseCandidates([release], target);
  assert.ok(candidates.length <= 1, 'Ambiguous platform release');
  if (!candidates.length) continue;
  const candidate = candidates[0];
  assertFormalCnbVersion(candidate, compareVersions);
  const raw = await text(downloadUrl('github', tag, candidate.manifest), 128 * 1024);
  assert.equal(
    await text(downloadUrl('cnb', tag, candidate.manifest), 128 * 1024),
    raw,
    'Mirror manifest differs from GitHub',
  );
  const info = yaml.load(raw);
  if (target === 'windows-x64') verifyWindowsManifest(candidate, info);
  const selected = manifestFile(info, candidate);
  const names = [candidate.manifest, selected.url];
  if (target === 'macos-arm64') {
    const name = `VoxCue-${candidate.version}-arm64.dmg`;
    const dmg = release.assets.find((asset) => asset?.name === name && asset.state === 'uploaded');
    assert.ok(Number.isSafeInteger(dmg?.size) && dmg.size > 0 &&
      typeof dmg.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(dmg.digest),
    'Missing public Mac DMG with a trusted digest');
    const authenticated = await verifyMacManifest(candidate, info);
    for (const field of ['delta', 'olderDelta']) {
      const delta = macDeltaFile(info, candidate, field);
      assert.deepEqual(authenticated[field], delta, `Untrusted Mac ${field} signature`);
      if (!delta) continue;
      for (const source of ['github', 'cnb']) {
        const plan = await text(downloadUrl(source, tag, delta.url), delta.size);
        assert.equal(Buffer.byteLength(plan), delta.size);
        assert.equal(createHash('sha512').update(plan).digest('base64'), delta.sha512,
          'Differential plan differs from the manifest');
      }
      names.push(delta.url);
    }
    await verifyMirroredFile(name, dmg.size, 'sha256', dmg.digest.slice('sha256:'.length), 'hex');
  }
  await verifyMirroredFile(selected.url, selected.size, 'sha512', selected.sha512, 'base64');
  if (target === 'windows-x64') {
    const name = selected.url + '.blockmap';
    const asset = release.assets.find((item) => item.name === name && item.state === 'uploaded');
    await checkMap(tag, asset);
    names.push(name);
  }
  for (const name of names)
    ready.set(
      name,
      release.assets.find((asset) => asset.name === name),
    );
  console.log(`Verified complete ${target} ${candidate.version}`);
}
assert.ok(ready.size, 'No complete stable platform release');
for (const previous of history)
  if (previous.tag !== tag) await checkMap(previous.tag, previous.asset);
const existing = index.releases.filter((release) => release.tag_name === tag);
assert.ok(existing.length <= 1, 'Ambiguous existing release');
for (const asset of existing[0]?.assets ?? []) {
  if (asset.name.endsWith('.blockmap') && asset.digest)
    assert.equal(ready.get(asset.name)?.digest, asset.digest, 'Would replace a pinned historical blockmap');
  assert.equal(
    ready.get(asset.name)?.size, asset.size,
    'Would remove or replace an indexed asset: ' + asset.name,
  );
}
const entry = {
  draft: false,
  prerelease: false,
  tag_name: tag,
  published_at: existing[0]?.published_at ?? release.published_at,
  assets: [...ready.values()].map(({ name, size, digest }) => ({
    name, size, state: 'uploaded', ...(name.endsWith('.blockmap') ? { digest } : {}),
  })),
};
index.releases = [...index.releases.filter((release) => release.tag_name !== tag), entry];
assert.ok(index.releases.length < 1000 && Buffer.byteLength(JSON.stringify(index, null, 2) + '\n') <= 2 * 1024 * 1024,
  'Generated index exceeds client limits');
const directory = await mkdtemp(path.join(tmpdir(), 'voxcue-cnb-index-'));
const file = path.join(directory, 'releases.json');
await writeFile(file, JSON.stringify(index, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ file, tag, releases: index.releases.length }));
