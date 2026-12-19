import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import type { ReleaseFetch } from '../../../shared/electron/backend/updates/provider';
import {
  macArchiveByteLimit,
  macDeltaCopyLimit,
  releaseAssetUrl,
  type MacDeltaFile,
  type ReleaseCandidate,
} from '../../../shared/electron/backend/updates/releases';
import {
  openArchive,
  sameArchiveVersion,
  verifyDownload,
  writeUpdateBytes,
} from './download';
import { transferBytes, DownloadTransfer } from '../../../shared/electron/backend/transfer';
import type { SignedMacUpdate } from './manifest';

type CopyRange = [targetOffset: number, baseOffset: number, size: number];

function copyRanges(value: unknown, targetSize: number, delta: MacDeltaFile): CopyRange[] {
  if (!Array.isArray(value) || !value.length || value.length > macDeltaCopyLimit)
    throw Error('Invalid Mac differential ranges');
  let previousEnd = 0;
  let reusableBytes = 0;
  for (const range of value) {
    if (!Array.isArray(range) || range.length !== 3 || !range.every(Number.isSafeInteger))
      throw Error('Invalid Mac differential range');
    const [target, base, size] = range;
    if (target < previousEnd || base < 0 || size <= 0 ||
        target + size > targetSize || base + size > delta.base.size)
      throw Error('Mac differential range exceeds its archive');
    previousEnd = target + size;
    reusableBytes += size;
  }
  if (reusableBytes <= delta.size) throw Error('Mac differential would not save any transfer');
  return value;
}

// A read failure on the old ZIP can use the full download. Keep errno on
// output and journal failures so the driver stops before retrying those.
function baselineReadFailed(cause: unknown): never {
  throw Error('Cannot read Mac differential baseline', { cause });
}

export async function downloadDifferential(
  candidate: ReleaseCandidate,
  update: SignedMacUpdate,
  delta: MacDeltaFile,
  baseline: string,
  partial: string,
  signal: AbortSignal,
  fetcher: ReleaseFetch,
  progress: (percent: number) => void,
  started: () => void,
  created: (output: FileHandle) => Promise<void>,
) {
  if (update.size > macArchiveByteLimit) throw Error('Update archive too large');
  const verified = await verifyDownload(baseline, delta.base, signal).catch(baselineReadFailed);
  const plan = Buffer.alloc(delta.size);
  let planOffset = 0;
  started();
  await transferBytes(releaseAssetUrl(candidate, delta.url), plan.length, signal, fetcher, chunk => {
    plan.set(chunk, planOffset);
    planOffset += chunk.length;
  });
  if (createHash('sha512').update(plan).digest('base64') !== delta.sha512)
    throw Error('Mac differential plan checksum mismatch');
  const copies = copyRanges(JSON.parse(plan.toString('utf8')), update.size, delta);
  const input = await openArchive(baseline).catch(baselineReadFailed);
  try {
    if (!sameArchiveVersion(verified, await input.stat().catch(baselineReadFailed))) throw Error('Mac differential baseline changed');
    signal.throwIfAborted();
    const output = await open(partial, 'wx', 0o600);
    try {
      await created(output);
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      const transfer = new DownloadTransfer(candidate, fetcher, signal);
      let written = 0;
      const write = async (chunk: Uint8Array, active: AbortSignal) => {
        await writeUpdateBytes(output, chunk, active);
        written += chunk.length;
        progress(100 * written / update.size);
      };
      const downloadTo = async (offset: number) => {
        const gap = offset - written;
        if (!gap) return;
        await transfer.read(written, gap, write);
      };
      for (const [offset, start, size] of copies) {
        await downloadTo(offset);
        for (let remaining = size; remaining > 0;) {
          signal.throwIfAborted();
          const { bytesRead } = await input.read(buffer, 0, Math.min(remaining, buffer.length), start + size - remaining)
            .catch(baselineReadFailed);
          if (!bytesRead) throw Error('Truncated Mac differential baseline');
          await write(buffer.subarray(0, bytesRead), signal);
          remaining -= bytesRead;
        }
      }
      await downloadTo(update.size);
      if (!sameArchiveVersion(verified, await input.stat().catch(baselineReadFailed))) throw Error('Mac differential baseline changed');
      await output.sync();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  // The native installer still receives the original signed ZIP, byte for byte.
  return verifyDownload(partial, update, signal);
}
