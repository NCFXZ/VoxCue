import { constants, createReadStream, type BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { atomicFile } from './atomicFile';
import { holdOperationLease, operationLeaseAbsent } from './operationLease';

const outputId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const journalFolder = (userData: string) => path.join(userData, 'pending-account-exports');
const outputName = (id: string) => '.voxcue-export-' + id + '.tmp';
type OutputIdentity = { parent: string; dev: string; ino: string; birth: string };
type OutputMarker = OutputIdentity & ({ version: 2 } | { version?: undefined; pid: number });

async function removeIfOwned(id: string, identity: OutputIdentity) {
  if (typeof identity?.parent !== 'string' || !path.isAbsolute(identity.parent) ||
      ![identity.dev, identity.ino, identity.birth].every(value => typeof value === 'string' && /^\d+$/.test(value)))
    throw Error('导出临时文件标记无效。');
  const parent = await realpath(identity.parent);
  if (parent !== identity.parent) throw Error('临时导出路径已变化。');
  const file = path.join(parent, outputName(id));
  const stat = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat?.isFile() && stat.dev.toString() === identity.dev && stat.ino.toString() === identity.ino &&
      stat.birthtimeNs.toString() === identity.birth) await unlink(file);
}

// The journal is private to the application's user data. Never scan a user-selected destination.
export async function recoverExportOutputs(userData: string) {
  const directory = journalFolder(userData);
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const entry of entries) {
    if (!entry.isFile() || !outputId.test(entry.name)) continue;
    const marker = path.join(directory, entry.name);
    try {
      const stat = await lstat(marker);
      if (!stat.isFile() || stat.size > 64 * 1024) continue;
      const identity: OutputMarker = JSON.parse(await readFile(marker, 'utf8'));
      if (identity.version === 2) {
        if (!(await operationLeaseAbsent('account-export', entry.name.replaceAll('-', '')))) continue;
      } else {
        if (identity.version !== undefined || !Number.isSafeInteger(identity.pid) ||
            identity.pid < 1 || identity.pid > 0x7fffffff) continue;
        try { process.kill(identity.pid, 0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue; }
      }
      await removeIfOwned(entry.name, identity);
      await unlink(marker);
    } catch { /* A disconnected volume or unreadable marker can be retried on a later launch. */ }
  }
}

export async function copyAccountExport(zip: string, destination: string, userData: string, signal: AbortSignal) {
  await writeExportOutput(() => createReadStream(zip), destination, userData, signal);
}

const sameFile = (current: BigIntStats, original: BigIntStats) =>
  current.isFile() && current.nlink === 1n && current.dev === original.dev &&
  current.ino === original.ino && current.birthtimeNs === original.birthtimeNs;

async function rollbackOutput(destination: string, output: BigIntStats, partial = false) {
  const parent = path.dirname(destination);
  if (await realpath(parent) !== parent) return;
  const current = await lstat(destination, { bigint: true });
  if (sameFile(current, output) && (partial ||
      (current.mtimeNs === output.mtimeNs && current.size === output.size))) await unlink(destination);
}

// Volumes without hard links need a second copy. Both identities must come from
// open handles: a path can already name somebody else's file when copying ends.
async function copyExclusive(temporary: string, destination: string, finished: BigIntStats, signal?: AbortSignal) {
  const input = await open(temporary, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let created: BigIntStats | undefined;
  try {
    const source = await input.stat({ bigint: true });
    if (!sameFile(source, finished) || source.size !== finished.size || source.mtimeNs !== finished.mtimeNs)
      throw Error('临时导出路径已变化。');
    signal?.throwIfAborted();
    const target = await open(destination, 'wx', 0o600);
    try {
      created = await target.stat({ bigint: true });
      await pipeline(input.createReadStream(), target.createWriteStream(), { signal });
    } finally { await target.close(); }
    const output = await lstat(destination, { bigint: true });
    if (!sameFile(output, created) || output.size !== finished.size) throw Error('临时导出路径已变化。');
    signal?.throwIfAborted();
    return output;
  } catch (error) {
    if (created) await rollbackOutput(destination, created, true);
    throw error;
  } finally { await input.close(); }
}

// Register the empty file before writing private data, including recording snapshots.
export async function writeExportOutput(
  source: () => Readable, destination: string, userData?: string, signal?: AbortSignal, check?: (size: number) => void,
  exclusive = false,
) {
  signal?.throwIfAborted();
  const parent = await realpath(path.dirname(destination));
  if (parent !== path.dirname(destination)) throw Error('临时导出路径已变化。');
  const id = randomUUID();
  const marker = userData && path.join(journalFolder(userData), id);
  if (marker) await mkdir(path.dirname(marker), { recursive: true, mode: 0o700 });
  const temporary = path.join(parent, outputName(id));
  const handle = await open(temporary, 'wx', 0o600);
  let identity: OutputMarker | undefined;
  let releaseLease: (() => Promise<void>) | undefined;
  let registered = false;
  let published = false;
  try {
    try {
      const stat = await handle.stat({ bigint: true });
      identity = { parent, dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs), version: 2 };
      if (marker) {
        releaseLease = await holdOperationLease('account-export', id.replaceAll('-', ''));
        await atomicFile(marker, JSON.stringify(identity), signal);
        registered = true;
      }
      await pipeline(source(), handle.createWriteStream(), { signal });
    } finally {
      await handle.close();
    }
    const finished = await lstat(temporary, { bigint: true });
    if (!finished.isFile() || finished.nlink !== 1n || String(finished.dev) !== identity.dev ||
        String(finished.ino) !== identity.ino || String(finished.birthtimeNs) !== identity.birth)
      throw Error('临时导出路径已变化。');
    signal?.throwIfAborted();
    check?.(Number(finished.size));
    if (exclusive) {
      // Hard links atomically publish only into a vacant name. The temporary
      // name remains covered by its journal until the final cleanup.
      let output = finished;
      try { await link(temporary, destination); }
      catch (error) {
        // Removable volumes may lack hard links. Never overwrite a file which
        // appeared after the export directory was created.
        if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error;
        signal?.throwIfAborted();
        output = await copyExclusive(temporary, destination, finished, signal);
      }
      return () => rollbackOutput(destination, output);
    }
    await rename(temporary, destination);
    published = true;
  } finally {
    try {
      if (identity && !published) await removeIfOwned(id, identity);
      if (registered && marker) await unlink(marker).catch(() => { /* Retried on startup. */ });
    } finally { await releaseLease?.(); }
  }
}
