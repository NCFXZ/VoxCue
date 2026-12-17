import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import workspace from '../../../shared/scripts/workspace.mjs';
import { watchTestDesktop } from '../../../shared/test/scripts/desktop-guard.mjs';
import { spawnTestProcess, testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { probe } from './window-probe.mjs';

const requireDesktop = () =>
  assert.equal(probe('desktop').interactive, true, 'The unlocked owner console is required');
requireDesktop();
const profile = path.join(testRoot, 'profile');
const entry = path.join(testRoot, 'account-network.cjs');
await mkdir(profile);
await copyFile(new URL('../fixtures/account-network.cjs', import.meta.url), entry);
await copyFile(new URL('../fixtures/network-speech-utility.cjs', import.meta.url), path.join(testRoot, 'network-speech-utility.cjs'));
// Compile the transport and all speech dependencies from the same checkout.
execFileSync(process.execPath, [
  workspace.platformRequire.resolve('typescript/bin/tsc'), '-p', 'tsconfig.electron.json',
  '--noCheck', '--outDir', testRoot,
], { cwd: workspace.platformRoot, windowsHide: true, stdio: 'inherit' });
for (const name of ['ws', 'sherpa-onnx-node', 'sherpa-onnx-win-x64'])
  await cp(path.dirname(workspace.platformRequire.resolve(name + '/package.json')), path.join(testRoot, 'node_modules', name), { recursive: true });
await copyFile(path.join(workspace.platformRoot, 'native/bin/silero_vad.onnx'), path.join(testRoot, 'silero_vad.onnx'));
// Generate speech into this run's private file. No input or playback device.
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Speech
  $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $voice.SetOutputToWaveFile($env:VOXCUE_WAVE_FIXTURE)
    $voice.Speak('This is a local synthetic speech transport test.')
  } finally { $voice.Dispose() }
`], { windowsHide: true, timeout: 15000, env: { ...process.env, VOXCUE_WAVE_FIXTURE: path.join(testRoot, 'speech.wav') } });
requireDesktop();
const child = spawnTestProcess(
  workspace.platformRequire('electron'),
  [entry, '--user-data-dir=' + profile],
  {
    cwd: workspace.platformRoot,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    windowsHide: true,
    stdio: 'inherit',
  },
);
const guard = watchTestDesktop(child, requireDesktop);
const timer = setTimeout(() => child.kill(), 45000);
try {
  const [code] = await once(child, 'close');
  if (guard.failure) throw guard.failure;
  assert.equal(code, 0, 'The isolated Electron account network check failed');
} finally {
  clearTimeout(timer);
  guard.release();
}
