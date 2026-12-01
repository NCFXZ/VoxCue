import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { lstat, mkdir, readFile, readdir, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { holdExclusiveFiles, probe } from './window-probe.mjs';

assert.equal(process.platform, 'win32');
const data = path.join(testRoot, 'current');
const legacy = path.join(testRoot, 'legacy');
const include = path.resolve('scripts/installer-data.nsh');
const nsis = path.resolve('.cache/electron-builder/nsis-3.0.4.1');
const tool = (await readdir(nsis, { withFileTypes: true })).find(item => item.isDirectory());
assert.ok(tool, 'Pinned NSIS compiler is missing');

function run(executable, args, expected = 0) {
  const result = spawnSync(executable, args, { windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, expected, result.error?.message ?? result.stdout + result.stderr);
  return result.stdout.trim();
}

function runFixture(executable, args, expected = 0) {
  assert.equal(probe('desktop').interactive, true, 'Requires the unlocked owner console');
  return run(executable, args, expected);
}

async function build(name, guard) {
  const writer = path.join(testRoot, name + '-writer.exe');
  const uninstaller = path.join(testRoot, name + '.exe');
  const source = path.join(testRoot, name + '.nsi');
  await writeFile(source, `
Unicode true
Name "VoxCue isolated data preflight"
OutFile "${writer}"
RequestExecutionLevel user
SilentInstall silent
SilentUnInstall silent
!include LogicLib.nsh
Var installMode
!define VOXCUE_INSTALLER_DATA_DIRECTORY "${data}"
!define VOXCUE_INSTALLER_LEGACY_DATA_DIRECTORY "${legacy}"
!include "${guard}"
Section
  WriteUninstaller "${uninstaller}"
SectionEnd
Section "Uninstall"
  StrCpy $installMode "current"
  Call un.VoxCueRemoveData
  IfErrors 0 +2
  SetErrorLevel 8
SectionEnd
`);
  run(path.join(nsis, tool.name, 'Bin/makensis.exe'), ['/WX', '/V2', '/INPUTCHARSET', 'UTF8', source]);
  runFixture(writer, ['/S']);
  return uninstaller;
}

const remove = await build('regular', include);
const args = ['/S', '_?=' + testRoot];
for (const root of [data, legacy]) {
  await mkdir(root);
  await writeFile(path.join(root, 'marker'), path.basename(root));
}
const assertPreserved = async () => {
  for (const root of [data, legacy]) {
    assert.equal(await readFile(path.join(root, 'marker'), 'utf8'), path.basename(root));
  }
};
const privateDir = path.join(legacy, 'restricted');
await mkdir(privateDir);
await writeFile(path.join(privateDir, 'child'), 'retain');
const sid = run('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(/S-1-[\d-]+/)?.[0];
assert.ok(sid);
run('icacls.exe', [privateDir, '/deny', '*' + sid + ':(RD)']);
try {
  assert.ok((await lstat(privateDir)).isDirectory(), 'Attributes must remain readable');
  await assert.rejects(readdir(privateDir), error => ['EPERM', 'EACCES'].includes(error.code));
  runFixture(remove, args, 8);
  await assertPreserved();
} finally {
  run('icacls.exe', [privateDir, '/remove:d', '*' + sid]);
}
assert.equal(await readFile(path.join(privateDir, 'child'), 'utf8'), 'retain');
const linked = path.join(data, 'redirect');
await symlink(privateDir, linked, 'junction');
try {
  runFixture(remove, args, 8);
  await assertPreserved();
} finally {
  await unlink(linked);
}

// Inject an I/O error after FindFirst succeeds. Only the fixture's temporary
// copy substitutes the one native result. The cleanup and callers are original.
const regular = await readFile(include, 'utf8');
const call = "System::Call 'kernel32::FindNextFileW(p r2,p r1)i.r3 ?e'";
assert.equal(regular.split(call).length, 2);
const fault = path.join(testRoot, 'interrupted.nsh');
await writeFile(fault, regular.replace(call,
  '${If} $0 == "' + legacy + '"\n        StrCpy $3 0\n        Push 1117\n      ${Else}\n        ' +
  call + '\n      ${EndIf}'));
runFixture(await build('interrupted', fault), args, 8);
await assertPreserved();
runFixture(remove, args);
for (const root of [data, legacy]) await assert.rejects(lstat(root), { code: 'ENOENT' });
runFixture(remove, args);
console.log('PASS NTFS denied enumeration, interrupted FindNext, junction, successful deletion and absent roots');

const require = createRequire(import.meta.url);
const { eraseLocalAccount, accountErasureMarker } = require('../../dist-electron/shared/electron/backend/accountErasure.js');
const { profileDirectoryName } = require('../../dist-electron/shared/electron/accountProfilePaths.js');
const accounts = path.join(testRoot, 'account-erasure');
const owner = 'account:' + randomUUID(), other = 'account:' + randomUUID();
const profile = account => path.join(accounts, 'account-profiles', profileDirectoryName(account));
const recordings = account => path.join(accounts, 'interview-recordings-v1', profileDirectoryName(account));
const marker = async directory => {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'synthetic.txt');
  await writeFile(file, 'synthetic', { flag: 'wx' });
  return file;
};
const kept = await Promise.all([profile(other), recordings(other), path.join(accounts, 'component-cache'),
  path.join(accounts, 'cloud-account')].map(marker));
const pending = path.join(accounts, accountErasureMarker);
await writeFile(pending, 'synthetic');
kept.push(pending);
const personal = await marker(profile(owner));
let browserClears = 0;
const erase = () => eraseLocalAccount(accounts, async () => { browserClears++; }, owner,
  { sharedSession: false, legacyMarker: false });
await symlink(recordings(other), recordings(owner), 'junction');
try {
  await assert.rejects(erase(), /资料路径已重定向/);
} finally { await unlink(recordings(owner)); }

const restricted = path.join(recordings(owner), 'nested');
const recording = await marker(restricted);
run('icacls.exe', [restricted, '/deny', '*' + sid + ':(RD)']);
try {
  await assert.rejects(readdir(restricted), { code: /^(EPERM|EACCES)$/ });
  await assert.rejects(erase(), { code: /^(EPERM|EACCES)$/ });
} finally { run('icacls.exe', [restricted, '/remove:d', '*' + sid]); }
assert.equal(browserClears, 0);
assert.equal(await readFile(personal, 'utf8'), 'synthetic');
const release = await holdExclusiveFiles([recording]);
try {
  await assert.rejects(erase(), { code: /^(EBUSY|EPERM|EACCES)$/ });
  assert.equal(browserClears, 1);
} finally { await release(); }
assert.equal(await readFile(recording, 'utf8'), 'synthetic');
await erase();
assert.equal(browserClears, 2);
for (const directory of [profile(owner), recordings(owner)]) await assert.rejects(lstat(directory), { code: 'ENOENT' });
for (const file of kept) assert.equal(await readFile(file, 'utf8'), 'synthetic');
console.log('PASS account erasure preflight, locked recording retry and other-owner, session, marker and model isolation');
