import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import workspace from '../../shared/scripts/workspace.mjs';

// ASAR matches file globs against absolute build paths. Basenames also match
// when Packager runs beneath the launcher's hidden staging directory.
export const workerAsarOptions = {
  unpack: '{atomicFile,boundedJson,cancellable,transcription}.js',
  unpackDir:
    '{node_modules,dist-electron/shared/electron/backend/speech,dist-electron/shared/electron/backend/knowledge,dist-electron/shared/electron/backend/screenshot,dist-electron/shared/electron/contracts,dist-electron/macos/electron/speech}',
};

export const speechWorkerEntries = [
  'macos/electron/speech/process.js',
  'macos/electron/speech/echoCancellation.js',
  'shared/electron/backend/speech/worker.js',
  'shared/electron/backend/speech/recognizer-worker.js',
];

const copilotPackage = 'node_modules/@microsoft/copilot-sdk-darwin-arm64';
const copilotPrebuild = copilotPackage + '/prebuilds/darwin-arm64';
const codexRuntime = 'node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin';

export async function verifyBundledProviderRuntimes(archive) {
  const asar = await import(workspace.platformRequire.resolve('@electron/asar'));
  const unpacked = archive + '.unpacked';
  const entries = asar.listPackage(archive);
  assert.ok(!entries.some((entry) =>
    /\/node_modules\/(?:@github\/copilot-sdk(?:[-/]|$)|(?:@microsoft\/copilot-sdk-|@openai\/codex-)(?!darwin-arm64(?:\/|$)))/.test(entry),
  ), 'Unexpected Copilot or Codex platform package');
  for (const [name, version] of [
    ['@microsoft/copilot-sdk', '2.0.11'],
    ['@microsoft/copilot-sdk-darwin-arm64', '2.0.11'],
    ['@openai/codex', '0.175.0'],
    ['@openai/codex-darwin-arm64', '0.175.0-darwin-arm64'],
  ]) {
    const manifest = asar.extractFile(archive, `node_modules/${name}/package.json`);
    assert.equal(JSON.parse(manifest).version, version, name);
  }
  const executables = [
    `${copilotPrebuild}/copilot-runtime`,
    `${copilotPrebuild}/copilot-launcher`,
    `${copilotPackage}/ripgrep/bin/darwin-arm64/rg`,
    `${copilotPackage}/tgrep/bin/darwin-arm64/tgrep`,
    `${codexRuntime}/bin/codex`,
    `${codexRuntime}/bin/codex-code-mode-host`,
  ];
  for (const file of [
    ...executables,
    'node_modules/@microsoft/copilot-sdk/dist/cjs/index.js',
    'node_modules/@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node',
    `${copilotPrebuild}/runtime.node`,
    `${copilotPrebuild}/libMicrosoftAuthClientCore.dylib`,
    `${copilotPrebuild}/libMicrosoftAuthClientCore.dylib.stamp.json`,
    `${copilotPrebuild}/OneAuthInterop.LICENSE.txt`,
    `${copilotPrebuild}/Unicode.LICENSE.txt`,
    `${copilotPackage}/schemas/runtime-contracts.schema.json`,
    `${copilotPackage}/builtin-skills/discover-resources/SKILL.md`,
    `${copilotPackage}/plugins/computer-use/Copilot Computer Use.app/Contents/Info.plist`,
  ]) {
    const physical = path.join(unpacked, file);
    assert.equal(asar.statFile(archive, file).unpacked, true, file);
    assert.ok((await lstat(physical)).isFile(), file);
  }
  for (const file of executables)
    await access(path.join(unpacked, file), constants.X_OK);

  const physicalRoot = await realpath(unpacked);
  const sdkManifest = path.join(physicalRoot, 'node_modules/@microsoft/copilot-sdk/package.json');
  const sdk = JSON.parse(await readFile(sdkManifest, 'utf8'));
  const resolve = createRequire(sdkManifest).resolve;
  for (const dependency of Object.keys(sdk.dependencies)) {
    const physical = resolve(dependency);
    assert.ok(physical.startsWith(physicalRoot + path.sep), `Dependency outside bundle: ${dependency}`);
    assert.equal(asar.statFile(archive, path.relative(physicalRoot, physical)).unpacked, true, dependency);
  }
}

export async function verifyWorkerModules(archive, entries = [
  ...speechWorkerEntries, 'shared/electron/backend/knowledge/process.js',
]) {
  const asar = await import(workspace.platformRequire.resolve('@electron/asar'));
  const ts = workspace.platformRequire('typescript');
  const root = await realpath(path.join(archive + '.unpacked', 'dist-electron'));
  const pending = entries.map(entry => path.join(root, entry));
  const seen = new Set();
  while (pending.length) {
    const file = await realpath(pending.pop());
    if (seen.has(file)) continue;
    seen.add(file);
    assert.ok(file.startsWith(root + path.sep), 'Worker dependency outside unpacked output: ' + file);
    const relative = path.join('dist-electron', path.relative(root, file));
    assert.equal(asar.statFile(archive, relative).unpacked, true, relative);
    const bytes = await readFile(file);
    assert.ok(bytes.equals(await readFile(path.join(workspace.platformRoot, relative))), relative);
    if (!file.endsWith('.js')) continue;
    const resolve = createRequire(file).resolve;
    for (const { fileName } of ts.preProcessFile(bytes.toString(), true, true).importedFiles) {
      if (fileName.startsWith('./') || fileName.startsWith('../')) pending.push(resolve(fileName));
    }
  }
}
