import type { FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { DownloadOptions } from 'builder-util-runtime';
import type { DownloadSource } from '../downloads';
import type { ReleaseCandidate } from './releases';
import { DownloadTransfer, TransferError } from '../transfer';

/** One SDK hash/progress pipeline spans all ranges of the signed NSIS installer. */
export async function writeWindowsInstaller(
  file: FileHandle,
  candidate: ReleaseCandidate,
  fetcher: typeof fetch,
  signal: AbortSignal,
  options: DownloadOptions,
  runtime: typeof import('builder-util-runtime'),
  retryWith?: (source: DownloadSource) => void,
) {
  signal.throwIfAborted();
  if (!options.sha512) throw Error('Missing Windows installer digest');
  const failure = new AbortController();
  const active = AbortSignal.any([signal, failure.signal]);
  const transfer = new DownloadTransfer(candidate, fetcher, active);
  const size = candidate.binary.size;
  const digest = new runtime.DigestTransform(options.sha512, 'sha512', 'base64');
  const input = options.onProgress
    ? new runtime.ProgressCallbackTransform(size, options.cancellationToken, options.onProgress)
    : digest;
  // A failed differential may have left bytes in this same owned slot.
  await file.truncate(0);
  const output = file.createWriteStream({ start: 0 });
  const finished = pipeline(input === digest ? [digest, output] : [input, digest, output], { signal })
    .catch(error => failure.abort(error));
  try {
    await transfer.read(0, size, chunk => new Promise<void>((resolve, reject) =>
      input.write(chunk, error => error ? reject(error) : resolve()),
    ), { failover: !!retryWith });
    input.end();
    await finished;
    active.throwIfAborted();
  } catch (error) {
    input.destroy();
    await finished;
    signal.throwIfAborted();
    if (error instanceof TransferError && error.restartFull) retryWith?.(transfer.source);
    else if ((error as NodeJS.ErrnoException).code === 'ERR_CHECKSUM_MISMATCH' && transfer.checksumRetry)
      retryWith?.(transfer.checksumRetry);
    throw error;
  }
}
