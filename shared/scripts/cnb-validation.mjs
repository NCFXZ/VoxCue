import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import workspace from './workspace.mjs';

function verifyReleaseTag(candidate) {
  const version = /(?:^|-)v?(\d+\.\d+\.\d+)$/.exec(candidate.tag)?.[1];
  assert.equal(version, candidate.version, 'Release tag and artifact version differ');
}

// Use the same Windows verifier as packaged clients on either publisher host.
export function verifyWindowsManifest(candidate, metadata) {
  verifyReleaseTag(candidate);
  const load = workspace.platformRequire;
  const { protocol, publicKey } = load(path.join(workspace.repositoryRoot, 'windows/update-public-key.json'));
  assert.equal(protocol, 1);
  const { signedWindowsUpdate } = load(path.join(workspace.platformRoot,
    'dist-electron/shared/electron/backend/updates/windowsManifest.js'));
  signedWindowsUpdate(metadata, candidate, publicKey);
}

// Compile only the local, pure verifier in memory. Cross-platform publishing
// never needs the other platform's dependencies, build outputs or private keys.
export async function verifyMacManifest(candidate, metadata) {
  verifyReleaseTag(candidate);
  const load = workspace.platformRequire;
  const mac = path.join(workspace.repositoryRoot, 'macos');
  const { protocol, publicKey } = load(path.join(mac, 'update-public-key.json'));
  assert.equal(protocol, 1);
  const { outputFiles } = await load('esbuild').build({
    entryPoints: [path.join(mac, 'electron/updates/manifest.ts')],
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  const { signedMacUpdate } = await import('data:text/javascript;base64,' +
    Buffer.from(outputFiles[0].contents).toString('base64'));
  return signedMacUpdate(metadata, candidate, publicKey);
}

export function assertFormalCnbVersion(candidate, compareVersions) {
  assert.ok(compareVersions(candidate.version, '1.3.3') >= 0, 'Formal CNB installers start at 1.3.3');
}

export function validateHistory(index, releaseCandidates, compareVersions) {
  assert.ok(index?.schemaVersion === 1 && Array.isArray(index.releases) &&
    index.releases.length > 0 && index.releases.length < 1000, 'Invalid or empty existing index');
  const tags = new Set();
  const maps = [];
  for (const release of index.releases) {
    const windows = releaseCandidates([release], 'windows-x64');
    const mac = releaseCandidates([release], 'macos-arm64');
    assert.ok(windows.length <= 1 && mac.length <= 1 && (windows.length || mac.length),
      'Incomplete or ambiguous historical release');
    assert.ok(!tags.has(release.tag_name), 'Duplicate historical tag');
    tags.add(release.tag_name);
    const expected = new Set();
    for (const candidate of [...windows, ...mac]) {
      verifyReleaseTag(candidate);
      assertFormalCnbVersion(candidate, compareVersions);
      expected.add(candidate.manifest).add(candidate.binary.name);
      if (candidate.delta) expected.add(candidate.delta.name);
      if (candidate.olderDelta) expected.add(candidate.olderDelta.name);
    }
    if (windows.length) {
      const name = windows[0].binary.name + '.blockmap';
      expected.add(name);
      maps.push({ tag: release.tag_name, asset: release.assets.find(item => item.name === name) });
    }
    assert.ok(expected.size === release.assets.length && release.assets.every(asset => expected.has(asset.name)),
      'Incomplete or unknown historical assets');
  }
  return maps;
}

export async function verifyBlockmap(asset, request, lookup) {
  assert.ok(asset && asset.size > 0 && asset.size <= 2 * 1024 * 1024, 'Invalid published blockmap size');
  let expected = asset.digest;
  if (!expected && lookup) {
    const release = await lookup();
    const matches = release.assets.filter(item => item.state === 'uploaded' && item.name === asset.name);
    assert.equal(matches.length, 1, 'Missing or ambiguous published blockmap');
    assert.equal(matches[0].size, asset.size, 'Unexpected published blockmap size');
    expected = matches[0].digest;
    assert.match(expected, /^sha256:[a-f0-9]{64}$/, 'Missing published digest');
  }
  const digests = await Promise.all(['github', 'cnb'].map(async source => {
    const result = await request(source, asset.name);
    assert.ok(result.ok && result.body && Number(result.headers.get('content-length')) <= 2 * 1024 * 1024,
      'Missing/oversized blockmap: ' + asset.name);
    let bytes = 0;
    const hash = createHash('sha256');
    for await (const chunk of result.body) {
      bytes += chunk.length;
      assert.ok(bytes <= asset.size, 'Oversized blockmap');
      hash.update(chunk);
    }
    assert.equal(bytes, asset.size, 'Incomplete blockmap');
    return 'sha256:' + hash.digest('hex');
  }));
  if (expected) assert.equal(digests[0], expected, 'Blockmap differs from the published digest');
  assert.equal(digests[0], digests[1], 'Mirror blockmap differs from GitHub: ' + asset.name);
  return digests[0];
}
