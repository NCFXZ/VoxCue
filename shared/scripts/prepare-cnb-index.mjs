import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import workspace from './workspace.mjs';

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
assert.ok(
  index.schemaVersion === 1 && Array.isArray(index.releases) && index.releases.length < 999,
  'Invalid existing index',
);
for (const page of Array.from(
  { length: Math.ceil(index.releases.length / 100) },
  (_, page) => page,
))
  for (const target of ['windows-x64', 'macos-arm64'])
    releaseCandidates(index.releases.slice(page * 100, page * 100 + 100), target);
const release = JSON.parse(
  await text(
    `https://api.github.com/repos/${releaseRepository}/releases/tags/${encodeURIComponent(tag)}`,
    8 * 1024 * 1024,
  ),
);
assert.equal(release.tag_name, tag, 'The public release does not match the requested tag');
const ready = new Map();
for (const target of ['windows-x64', 'macos-arm64']) {
  const candidates = releaseCandidates([release], target);
  assert.ok(candidates.length <= 1, 'Ambiguous platform release');
  if (!candidates.length) continue;
  const candidate = candidates[0];
  assert.ok(
    compareVersions(candidate.version, '1.3.3') >= 0,
    'Formal CNB installers start at 1.3.3',
  );
  const raw = await text(downloadUrl('github', tag, candidate.manifest), 128 * 1024);
  assert.equal(
    await text(downloadUrl('cnb', tag, candidate.manifest), 128 * 1024),
    raw,
    'Mirror manifest differs from GitHub',
  );
  const info = yaml.load(raw);
  const selected = manifestFile(info, candidate);
  const names = [candidate.manifest, selected.url];
  if (target === 'macos-arm64') {
    const name = `VoxCue-${candidate.version}-arm64.dmg`;
    const dmg = release.assets.find((asset) => asset?.name === name && asset.state === 'uploaded');
    assert.ok(Number.isSafeInteger(dmg?.size) && dmg.size > 0 &&
      typeof dmg.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(dmg.digest),
    'Missing public Mac DMG with a trusted digest');
    let authenticated;
    if (workspace.platformName === 'macos') {
      const { signedMacUpdate } = require(path.join(workspace.platformRoot, 'dist-electron/macos/electron/updates/manifest.js'));
      const { protocol, publicKey } = require(path.join(workspace.platformRoot, 'update-public-key.json'));
      assert.equal(protocol, 1);
      authenticated = signedMacUpdate(info, candidate, publicKey);
    }
    for (const field of ['delta', 'olderDelta']) {
      const delta = macDeltaFile(info, candidate, field);
      if (authenticated) assert.deepEqual(authenticated[field], delta, `Untrusted Mac ${field} signature`);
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
    assert.ok(
      asset && asset.size > 0 && asset.size <= 2 * 1024 * 1024,
      'Invalid published blockmap size',
    );
    const maps = await Promise.all(
      ['github', 'cnb'].map(async (source) => {
        const result = await fetch(downloadUrl(source, tag, name), { credentials: 'omit', signal });
        assert.ok(
          result.ok &&
            result.body &&
            Number(result.headers.get('content-length')) <= 2 * 1024 * 1024,
          'Missing/oversized blockmap',
        );
        const chunks = [];
        let bytes = 0;
        for await (const chunk of result.body) {
          bytes += chunk.length;
          assert.ok(bytes <= asset.size, 'Oversized blockmap');
          chunks.push(chunk);
        }
        assert.equal(bytes, asset.size, 'Incomplete blockmap');
        const body = Buffer.concat(chunks);
        if (asset.digest) {
          const digest = 'sha256:' + createHash('sha256').update(body).digest('hex');
          assert.equal(digest, asset.digest, 'Blockmap differs from the published digest');
        }
        return body;
      }),
    );
    assert.deepEqual(maps[0], maps[1], 'Mirror blockmap differs from GitHub');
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
const existing = index.releases.filter((release) => release.tag_name === tag);
assert.ok(existing.length <= 1, 'Ambiguous existing release');
for (const asset of existing[0]?.assets ?? []) {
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
  assets: [...ready.values()].map(({ name, size }) => ({ name, size, state: 'uploaded' })),
};
index.releases = [...index.releases.filter((release) => release.tag_name !== tag), entry];
const directory = await mkdtemp(path.join(tmpdir(), 'voxcue-cnb-index-'));
const file = path.join(directory, 'releases.json');
await writeFile(file, JSON.stringify(index, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ file, tag, releases: index.releases.length }));
