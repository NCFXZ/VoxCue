import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import workspace from '../../../shared/scripts/workspace.mjs';
import { watchTestDesktop } from '../../../shared/test/scripts/desktop-guard.mjs';
import { prepareSpeechFixtures } from '../../../shared/test/scripts/model-fixtures.mjs';
import { spawnTestProcess, testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { requireUnlockedDesktop } from './desktop-session.mjs';

assert.equal(process.platform, 'darwin');
requireUnlockedDesktop();
const root = workspace.platformRoot;
const profile = path.join(testRoot, 'profile');
const entry = path.join(testRoot, 'account-network-main.cjs');
await mkdir(profile);
await copyFile(new URL('./account-network-main.cjs', import.meta.url), entry);
// Compile only into the owned run so an older dist-electron cannot mask a regression.
execFileSync(process.execPath, [
  workspace.platformRequire.resolve('typescript/bin/tsc'), '-p', 'tsconfig.electron.json',
  '--noCheck', '--outDir', testRoot,
], { cwd: root, stdio: 'inherit' });
for (const name of ['ws', 'sherpa-onnx-node', 'sherpa-onnx-darwin-arm64'])
  await cp(path.join(root, 'node_modules', name), path.join(testRoot, 'node_modules', name), { recursive: true });
for (const name of ['silero_vad.onnx', 'VoxCue.AudioClock.node'])
  await copyFile(path.join(root, 'native/bin', name), path.join(testRoot, name));

await copyFile(path.join(await prepareSpeechFixtures(), 'english.wav'), path.join(testRoot, 'speech.wav'));
requireUnlockedDesktop();
const child = spawnTestProcess(workspace.platformRequire('electron'), [
  entry, '--user-data-dir=' + profile, '--use-mock-keychain', '--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
], {
  cwd: testRoot, stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
});
const guard = watchTestDesktop(child, requireUnlockedDesktop);
const timer = setTimeout(() => child.kill(), 60000);
try {
  const [code] = await once(child, 'close');
  if (guard.failure) throw guard.failure;
  assert.equal(code, 0, 'Mac network fixture failed');
} finally {
  clearTimeout(timer);
  guard.release();
}
