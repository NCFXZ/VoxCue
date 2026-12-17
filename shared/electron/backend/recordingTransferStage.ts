import { randomUUID } from 'node:crypto';
import type { BigIntStats, Dirent } from 'node:fs';
import { lstat, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { operationLeaseAbsent, validLeaseToken } from './operationLease';

const stage = /^\.voxcue-recording-([a-f0-9]{32})-\d+-\d+-\d+\.tmp$/;
const name = (token: string, stat: BigIntStats) =>
  `.voxcue-recording-${token}-${stat.dev}-${stat.ino}-${stat.birthtimeNs}.tmp`;

// Stamp the identity while the file is empty. A crash before publication can
// leave a partial copy, and a crash after link() can leave a second name.
export async function openRecordingStage(parent: string, token: string) {
  if (!validLeaseToken(token)) throw Error('无效的录音操作。');
  const empty = path.join(parent, '.' + randomUUID() + '.tmp');
  const handle = await open(empty, 'wx', 0o600);
  try {
    const stat = await handle.stat({ bigint: true });
    const temporary = path.join(parent, name(token, stat));
    await rename(empty, temporary);
    return { handle, temporary, dev: stat.dev, ino: stat.ino };
  } catch (error) {
    await handle.close();
    await unlink(empty);
    throw error;
  }
}

export async function removeRecordingStage(file: string, token: string) {
  const stat = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat?.isFile() && path.basename(file) === name(token, stat)) await unlink(file);
}

export async function recoverRecordingStages(parent: string, entries: Dirent[]) {
  for (const entry of entries) {
    const token = entry.isFile() && stage.exec(entry.name)?.[1];
    if (!token) continue;
    try {
      if (!(await operationLeaseAbsent('recording-transfer', token))) continue;
      await removeRecordingStage(path.join(parent, entry.name), token);
    } catch { /* Retry unavailable files on the next recovery pass. */ }
  }
}
