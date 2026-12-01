import * as fs from 'node:fs/promises';
import path from 'node:path';
import { profileDirectoryName } from '../accountProfilePaths';
import { telemetryDetailQueueFile, telemetryQueueFile } from './telemetry/queue';
import { clearAtomicStaging } from './atomicFile';

export const accountErasureMarker = 'account-erasure.pending';
// Draft queues are inspected only during explicit account erasure.
export const telemetryErasureQueueSchemas: Record<string, readonly number[]> = {
  [telemetryQueueFile]: [1, 2],
  [telemetryDetailQueueFile]: [3],
  'telemetry-details-v3.json': [3],
  'telemetry-extensions-v4.json': [4],
  'telemetry-calls-v5.json': [5],
};
// Public models, update state, fixed host identity and application resources are deliberately absent.
export const personalDataPaths = [
  'cloud-account',
  'knowledge-v1',
  'interview-images-v1',
  'interview-recordings-v1',
  'chat-usage',
  'chatgpt-usage',
  ...Object.keys(telemetryErasureQueueSchemas),
  'copilot-runtime',
  'auth-data/credentials.bin',
  'auth-data/copilot-session.json',
  'auth-data/service.json',
  // Remove the retired connection marker only on an explicit account erasure.
  'auth-data/service-chatgpt-plan.json',
] as const;

async function inspectErasurePath(file: string) {
  const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (info && (info.isSymbolicLink() || await fs.realpath(file) !== file))
    throw Error('账号资料路径已重定向，清理已停止。');
  return info;
}

/** Call only after every consumer and renderer has stopped. Never follows a redirected target. */
export async function eraseLocalAccount(root: string, clearBrowser: () => Promise<void>, owner?: string,
  options: { sharedSession?: boolean; legacyMarker?: boolean } = {}) {
  const realRoot = await fs.realpath(root);
  const targets: string[] = [];
  // Owner-less markers are written exclusively by the previous, single-profile build.
  const paths = owner === undefined ? personalDataPaths : [
    path.join('account-profiles', profileDirectoryName(owner)),
    path.join('interview-recordings-v1', profileDirectoryName(owner)),
    ...(options.sharedSession === false ? [] : [...Object.keys(telemetryErasureQueueSchemas), 'cloud-account']),
  ];
  for (const relative of paths) {
    const target = path.join(realRoot, relative);
    if (!await inspectErasurePath(path.dirname(target))) continue;
    const info = await inspectErasurePath(target);
    if (!info) continue;
    // Enumerate every selected tree before the first deletion or browser clear.
    // fs.rm unlinks nested symlinks without traversing their targets.
    const folders = info.isDirectory() ? [target] : [];
    while (folders.length) {
      const folder = folders.pop()!;
      for (const entry of await fs.readdir(folder, { withFileTypes: true }))
        if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
    }
    targets.push(target);
  }
  if (owner === undefined || options.sharedSession !== false)
    await clearAtomicStaging(realRoot, Object.keys(telemetryErasureQueueSchemas));
  await clearBrowser();
  for (const target of targets) {
    // Browser shutdown yields to other processes. Check the path again before rm.
    if (await inspectErasurePath(path.dirname(target)) && await inspectErasurePath(target))
      await fs.rm(target, { recursive: true, force: true });
  }
  if (options.legacyMarker !== false) await fs.rm(path.join(realRoot, accountErasureMarker), { force: true });
}
