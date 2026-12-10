import { requireGuestIsolation } from './guest-isolation.mjs';
await requireGuestIsolation();
import { testRoot, spawnTestProcess } from '../../../shared/test/scripts/test-workspace.mjs';
import workspace from '../../../shared/scripts/workspace.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import assert from 'node:assert/strict';
import { verifyLocalApp } from '../../scripts/development-signing.mjs';
import { verifyBundledProviderRuntimes } from '../../scripts/worker-asar.mjs';
import { requireUnlockedDesktop } from './desktop-session.mjs';

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--synthetic-vault'));
const verifyVault = args.includes('--synthetic-vault');
const version = workspace.platformRequire(
  path.join(workspace.platformRoot, 'package.json'),
).version;
const directory = path.join(testRoot, 'archive');
await mkdir(directory);
const extracted = spawnSync(
  '/usr/bin/ditto',
  [
    '-x',
    '-k',
    path.join(
      process.env.VOXCUE_TEST_RELEASE_DIR || path.join(workspace.platformRoot, 'release', version),
      `VoxCue-${version}-arm64.zip`,
    ),
    directory,
  ],
  { encoding: 'utf8' },
);
assert.equal(extracted.status, 0, extracted.stderr);
verifyLocalApp(path.join(directory, 'VoxCue.app'),
  workspace.platformRequire(path.join(workspace.platformRoot, 'local-signing-public.json')), 'com.voxcue.app');
const archive = path.join(directory, 'VoxCue.app/Contents/Resources/app.asar');
await verifyBundledProviderRuntimes(archive);
const fixture = path.join(testRoot, 'packaged-runtimes.cjs');
const runFixture = fileURLToPath(new URL('../fixtures/package-runtimes.cjs', import.meta.url));
await writeFile(
  fixture,
  `const { app } = require('electron');
require(${JSON.stringify(runFixture)})(${JSON.stringify({
    archive, directory: path.join(testRoot, 'runtimes'), version, verifyVault,
  })}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });`,
);
requireUnlockedDesktop();
const child = spawnTestProcess(
  workspace.platformRequire('electron'),
  [fixture],
  {
    cwd: workspace.platformRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: undefined,
      COPILOT_TEST_USER_DATA: path.join(testRoot, 'profile'),
    },
    stdio: 'inherit',
  },
);
const timer = setTimeout(() => child.kill('SIGTERM'), 120000);
const code = await new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('exit', resolve);
}).finally(() => clearTimeout(timer));
assert.equal(code, 0, 'Final package runtime checks failed');
