import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import workspace from '../../../shared/scripts/workspace.mjs';

// Published, unchanged arm64 ZIPs. These pins authenticate the old bytes before
// staging or extracting them; a rebuilt old version is not an upgrade baseline.
// Current public baselines come from NCPub/VoxCue-release. Other pinned versions
// are available for explicitly selected historical checks.
const baselines = {
  '1.1.1': {
    size: 608058445,
    sha256: '9b567b8d7311424374dfb00e1a91af2ec109fed28d2da678f52329f99c4c982d',
  },
  '1.2.2': {
    size: 608213832,
    sha256: '718cc42a12ffc688ebaa44c398cbfa29d582f4a01d60ae766f183fc8363c7eeb',
  },
  '1.2.3': {
    size: 608206152,
    sha256: '903aa5de074248562fd9bee33e762306d55bc459d01332771abaa33431e22c99',
  },
  '1.3.1': {
    size: 609184237,
    sha256: 'd6069b37461bbac30085580d00471cf9c312182e4604c8f1fb59d8cc63bc549e',
  },
  '1.3.2': {
    size: 625430056,
    sha256: '339d9486fe052630a38fc31225f9b02956b06cad7468c2dc9d00a36b81002e00',
  },
  '1.3.3': {
    size: 625462195,
    sha256: 'ea80725bb940314b1696e88c0953621dd269938afe4215fc7360a6ca6477b9a6',
  },
  '1.3.5': {
    size: 625478366,
    sha256: 'a54fd18ec16721054d30df5d60d165a6f5f5d42883d20788f17435ae876d211c',
  },
  // https://github.com/NCPub/VoxCue-release/releases/download/v1.3.6/VoxCue-1.3.6-arm64.zip
  '1.3.6': {
    size: 625493117,
    sha256: '697e4019a00dc640b02a001aafa78cb28f54d75b20a889245c89df2b61d8bf28',
  },
  '1.5.1': {
    size: 625188595,
    sha256: 'd5aa8f5b8d984c2ef98906c0ed4270b28a32e98fbc8e57e34215827426779561',
  },
  '1.5.3': {
    size: 641747208,
    sha256: 'fa4eeb8ee15eaa9e9fd9caaf8dc37e4a2c543039dbc18eb59b9e3cd84bd816ca',
  },
  '1.5.5': {
    size: 663631945,
    sha256: 'cc7af56a08fe75d33e8df065ddf2bee1982660525d84f28d60b086ed0643c915',
  },
  '1.5.6': {
    size: 666404969,
    sha256: '505c70e84fa2cf223ad3c78d9e22442bdfb7203c470553157ebbd33acc0bc2e5',
  },
};
export function upgradeBaselinesFor(args) {
  const choices = args.filter(arg => arg.startsWith('--from='));
  if (!choices.length) return ['1.5.6', '1.5.5'];
  const versions = choices.map(choice => choice.slice('--from='.length));
  assert.ok(new Set(versions).size === versions.length &&
    versions.every(version => Object.hasOwn(baselines, version)), 'Select distinct authenticated upgrade baselines');
  return versions;
}

export async function verifiedUpgradeArchive(fromVersion) {
  assert.ok(
    typeof fromVersion === 'string' && Object.hasOwn(baselines, fromVersion),
    'Unsupported Mac upgrade baseline',
  );
  const archives = process.env.VOXCUE_TEST_UPGRADE_ARCHIVES ?? path.join(workspace.platformRoot, 'release');
  assert.ok(path.isAbsolute(archives), 'Upgrade archive directory must be absolute');
  const file = path.join(
    archives,
    fromVersion,
    `VoxCue-${fromVersion}-arm64.zip`,
  );
  const info = await lstat(file);
  assert.ok(info.isFile() && !info.isSymbolicLink(), 'Upgrade ZIP must be a regular file');
  assert.equal(await realpath(file), file, 'Upgrade ZIP must not use a redirected path');
  assert.equal(info.size, baselines[fromVersion].size, 'Published upgrade ZIP size changed');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  assert.equal(hash.digest('hex'), baselines[fromVersion].sha256, 'Published upgrade ZIP changed');
  return file;
}
