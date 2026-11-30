import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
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
