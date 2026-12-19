import { createHash, timingSafeEqual } from 'node:crypto';
import { constants, createReadStream, type BigIntStats, type Stats } from 'node:fs';
import { open, lstat, type FileHandle } from 'node:fs/promises';
import { macArchiveByteLimit } from '../../../shared/electron/backend/updates/releases';
import type { DownloadTransfer } from '../../../shared/electron/backend/transfer';

interface ArchiveIntegrity {
  size: number;
  sha512: string;
}

export class CorruptArchive extends Error {
  constructor(message: string, readonly observed: Stats) {
    super(message);
  }
}
export class UnsafeArchive extends Error {}

export function sameArchiveVersion(observed: Stats, current: Stats) {
  return current.isFile() && current.nlink === 1 && current.uid === observed.uid &&
    current.dev === observed.dev && current.ino === observed.ino && current.size === observed.size &&
    current.ctimeMs === observed.ctimeMs && current.mtimeMs === observed.mtimeMs;
}

export const openArchive = (file: string) =>
  open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

export const partialIdentity = (stat: BigIntStats) =>
  stat.isFile() && stat.ino > 0n && stat.birthtimeNs > 0n
    ? [stat.dev, stat.ino, stat.birthtimeNs].join('/')
    : undefined;

export async function verifyDownload(file: string, update: ArchiveIntegrity, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (update.size > macArchiveByteLimit) throw Error('Update archive too large');
  const input = await openArchive(file);
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.uid !== process.getuid!() || stat.nlink !== 1)
      throw new UnsafeArchive('Invalid update archive');
    if (stat.size !== update.size) throw new CorruptArchive('Invalid update archive size', stat);
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(file, { fd: input, signal, autoClose: false })) hash.update(chunk);
    signal?.throwIfAborted();
    if (!sameArchiveVersion(stat, await lstat(file)))
      throw Error('Update archive changed during verification');
    if (!timingSafeEqual(hash.digest(), Buffer.from(update.sha512, 'base64')))
      throw new CorruptArchive('Update archive checksum mismatch', stat);
    return stat;
  } finally {
    await input.close();
  }
}

export async function writeUpdateBytes(output: FileHandle, chunk: Uint8Array, signal: AbortSignal) {
  let offset = 0;
  while (offset < chunk.length) {
    signal.throwIfAborted();
    const { bytesWritten } = await output.write(chunk, offset);
    if (!bytesWritten) throw Error('Update archive write failed');
    offset += bytesWritten;
  }
}

export async function downloadArchive(
  transfer: DownloadTransfer,
  file: string,
  update: ArchiveIntegrity,
  signal: AbortSignal,
  progress: (percent: number) => void,
  created?: (output: FileHandle) => Promise<void>,
  failover = true,
) {
  if (update.size > macArchiveByteLimit) throw Error('Update archive too large');
  signal.throwIfAborted();
  let output: FileHandle | undefined;
  let bytes = 0;
  try {
    await transfer.read(0, update.size, async (chunk, active) => {
      await writeUpdateBytes(output!, chunk, active);
      bytes += chunk.length;
      progress((bytes / update.size) * 100);
    }, {
      failover,
      beforeRead: async () => {
        output = await open(file, 'wx', 0o600);
        await created?.(output);
      },
    });
    await output!.sync();
  } finally {
    await output?.close();
  }
  return verifyDownload(file, update, signal);
}
