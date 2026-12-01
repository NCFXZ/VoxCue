import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, chmod, writeFile, symlink, unlink, rename } from 'node:fs/promises';
import workspace from '../../../shared/scripts/workspace.mjs';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { requireUnlockedDesktop } from './desktop-session.mjs';

assert.equal(process.platform, 'darwin');
requireUnlockedDesktop();
const compiled = path.join(workspace.platformRoot, 'dist-electron/shared/electron');
const { TelemetryQueue, telemetryQueueFile, telemetryDetailQueueFile } = workspace.platformRequire(
  path.join(compiled, 'backend/telemetry/queue.js'));
const root = path.join(testRoot, 'queue');
await mkdir(root);
const file = path.join(root, 'telemetry-queue.json'),
  queue = new TelemetryQueue(file);
const at = Date.now(),
  installationId = randomUUID(),
  runId = randomUUID();
const event = () => ({
  schemaVersion: 2,
  id: randomUUID(),
  installationId,
  runId,
  firstSeenAt: at,
  occurredAt: at,
  version: workspace.platformRequire('./package.json').version,
  platform: 'macos',
  accountMode: 'local',
  data: { type: 'feature', feature: 'history_view' },
});
queue.add(event());
await queue.save();
const original = await readFile(file),
  held = await open(file, 'r');
try {
  assert.equal((await held.stat()).mode & 0o777, 0o600);
  queue.add(event());
  await queue.save();
  assert.deepEqual(
    await held.readFile(),
    original,
    'An open POSIX reader retains the old complete inode',
  );
  assert.equal(JSON.parse(await readFile(file, 'utf8')).events.length, 2);
} finally {
  await held.close();
}
const beforeFailure = await readFile(file);
await chmod(root, 0o500);
try {
  queue.add(event());
  await assert.rejects(queue.save(), (error) => ['EACCES', 'EPERM'].includes(error.code));
  assert.deepEqual(
    await readFile(file),
    beforeFailure,
    'A real filesystem denial preserves committed bytes',
  );
} finally {
  await chmod(root, 0o700);
}
const pending = [queue.save()];
for (let index = 0; index < 100; index++) {
  queue.add(event());
  pending.push(queue.save());
}
assert.equal(new Set(pending).size, 1, 'Concurrent callers share one writer');
await Promise.all(pending);
const saved = JSON.parse(await readFile(file, 'utf8'));
assert.equal(saved.events.length, 103);
assert.equal(new Set(saved.events.map((event) => event.id)).size, 103);
assert.equal((await readdir(root)).filter((name) => name.endsWith('.tmp')).length, 0);
console.log(
  'PASS Mac POSIX atomic replacement with open reader, real write denial preserves bytes, 101 merged saves, retry and temporary-file cleanup',
);

const { eraseOwnerDeviceData } = workspace.platformRequire(path.join(compiled, 'backend/cloud/eraseOwnerDeviceData.js'));
const { eraseLocalAccount } = workspace.platformRequire(path.join(compiled, 'backend/accountErasure.js'));
const { deferredOwnerRef } = workspace.platformRequire(path.join(compiled, 'backend/telemetry/identity.js'));
const { profileDirectory, profileDirectoryName } = workspace.platformRequire(path.join(compiled, 'accountProfilePaths.js'));
const userData = path.join(testRoot, 'account-erasure');
const origin = 'https://accounts.example.test';
const owner = randomUUID(), other = randomUUID();
const records = [owner, other].map(id => ({
  id: randomUUID(), installationId, identityRef: deferredOwnerRef(origin, installationId, id),
}));
await mkdir(userData);
const queues = [[telemetryQueueFile, 2], [telemetryDetailQueueFile, 3]];
const queueContents = (schemaVersion, events) => Buffer.from(JSON.stringify({ schemaVersion, events }));
for (const [name, schema] of queues)
  await writeFile(path.join(userData, name), queueContents(schema, records));
const orphan = path.join(userData, telemetryDetailQueueFile + '.' + randomUUID() + '.tmp');
await writeFile(orphan, 'synthetic unfinished write');
const eraseQueues = () => eraseOwnerDeviceData(userData, origin, owner);
await chmod(userData, 0o500);
try {
  await assert.rejects(eraseQueues(), error => ['EPERM', 'EACCES'].includes(error.code));
  for (const [name, schema] of queues)
    assert.deepEqual(await readFile(path.join(userData, name)), queueContents(schema, records));
  assert.equal(await readFile(orphan, 'utf8'), 'synthetic unfinished write');
} finally {
  await chmod(userData, 0o700);
}
for (let retry = 0; retry < 2; retry++) {
  await eraseQueues();
  await assert.rejects(readFile(orphan), { code: 'ENOENT' });
  for (const [name, schema] of queues)
    assert.deepEqual(await readFile(path.join(userData, name)), queueContents(schema, [records[1]]));
}
console.log('PASS account erasure retries after POSIX staging denial and preserves the exact remaining v2/v3 records');

const owned = 'account:' + owner;
const first = profileDirectory(userData, owned), second = profileDirectory(userData, 'account:' + other);
const recordingRoot = path.join(userData, 'interview-recordings-v1', profileDirectoryName(owned));
const blocked = path.join(recordingRoot, 'blocked');
for (const dir of [first, second, blocked]) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'sample'), dir);
}
let browserCleared = false;
const eraseProfile = () => eraseLocalAccount(userData, async () => { browserCleared = true; }, owned,
  { sharedSession: false, legacyMarker: false });
await chmod(blocked, 0);
try {
  await assert.rejects(eraseProfile(), error => ['EACCES', 'EPERM'].includes(error.code));
  assert.equal(browserCleared, false);
  for (const dir of [first, second]) assert.equal(await readFile(path.join(dir, 'sample'), 'utf8'), dir);
} finally {
  await chmod(blocked, 0o700);
}
assert.equal(await readFile(path.join(blocked, 'sample'), 'utf8'), blocked);
const redirect = path.join(userData, 'diverted-recordings');
await rename(recordingRoot, redirect);
for (const target of [second, path.join(userData, 'missing-target')]) {
  await symlink(target, recordingRoot);
  await assert.rejects(eraseProfile(), /重定向/);
  assert.equal(browserCleared, false);
  await unlink(recordingRoot);
}
await rename(redirect, recordingRoot);

const parent = path.dirname(first), heldProfiles = path.join(userData, 'held-profiles');
await rename(parent, heldProfiles);
await symlink(path.join(userData, 'missing-parent'), parent);
await assert.rejects(eraseProfile(), /重定向/);
assert.equal(browserCleared, false);
await unlink(parent);
await rename(heldProfiles, parent);

const foreign = path.join(userData, 'foreign-profiles'), foreignProfile = path.join(foreign, path.basename(first));
await mkdir(foreignProfile, { recursive: true });
await writeFile(path.join(foreignProfile, 'sample'), 'other application');
await assert.rejects(eraseLocalAccount(userData, async () => {
  await rename(parent, heldProfiles);
  await symlink(foreign, parent);
}, owned, { sharedSession: false, legacyMarker: false }), /重定向/);
assert.equal(await readFile(path.join(foreignProfile, 'sample'), 'utf8'), 'other application');
await unlink(parent);
await rename(heldProfiles, parent);
await eraseProfile();
assert.equal(browserCleared, true);
for (const dir of [first, recordingRoot]) await assert.rejects(readdir(dir), { code: 'ENOENT' });
assert.equal(await readFile(path.join(second, 'sample'), 'utf8'), second);
console.log('PASS owner profile and recording preflight detects unreadable or redirected paths before erasure; retry preserves the other owner');
