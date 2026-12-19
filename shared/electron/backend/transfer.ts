import { abortable } from './cancellable';
import { alternateReleaseChannel, downloadUrl, type DownloadSource } from './downloads';
import { preferMirror, transferPolicy as policy } from './transferPolicy';

export class TransferError extends Error {
  restartFull = false;
  retryable = true;
}

/** Stream an exact-length public response. Range bodies must identify their exact file span. */
export async function transferBytes(
  url: URL,
  size: number,
  signal: AbortSignal,
  fetcher: typeof fetch,
  consume: Consumer,
  { range, beforeRead, timeout }: {
    timeout?: { connectMs: number; idleMs: number };
    range?: { offset: number; archiveSize: number };
    beforeRead?: () => Promise<void>;
  } = {},
) {
  signal.throwIfAborted();
  const idle = new AbortController();
  signal = AbortSignal.any([signal, idle.signal]);
  let timer: ReturnType<typeof setTimeout>;
  const progressDeadline = (milliseconds: number) => {
    clearTimeout(timer);
    timer = setTimeout(
      () => idle.abort(Object.assign(new TransferError('Download stalled'), {
        name: 'TimeoutError',
      })),
      milliseconds,
    );
  };
  // Only transport errors permit switching mirrors. Leave storage errors
  // from beforeRead and consume unwrapped.
  const receive = async <T>(request: () => Promise<T>): Promise<T> => {
    try {
      return await abortable(request(), signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new TransferError('Download failed', { cause: error });
    }
  };
  // Bound connection/first byte, then only periods without useful progress.
  // A continuously advancing download has no total-duration throughput floor.
  progressDeadline(timeout?.connectMs ?? 30_000);
  try {
    const bytes = range ? `${range.offset}-${range.offset + size - 1}` : undefined;
    const response = await receive(async () => {
      const response = await fetcher(url, {
        signal, credentials: 'omit', redirect: 'follow', cache: 'no-store',
        headers: { 'Accept-Encoding': 'identity', ...(bytes ? { Range: `bytes=${bytes}` } : {}) },
      });
      if (signal.aborted) void response.body?.cancel().catch(() => {});
      return response;
    });
    const length = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if (response.status !== (range ? 206 : 200) || !response.body ||
        (length !== null && Number(length) !== size) ||
        (encoding !== null && encoding.toLowerCase() !== 'identity') ||
        (range && response.headers.get('content-range') !== `bytes ${bytes}/${range.archiveSize}`)) {
      void response.body?.cancel().catch(() => {});
      const error = new TransferError('Download failed');
      error.restartFull = !!range && [200, 206, 416].includes(response.status);
      error.retryable = response.status === 408 || response.status >= 500;
      throw error;
    }
    try {
      await beforeRead?.();
      signal.throwIfAborted();
    } catch (error) {
      void response.body.cancel().catch(() => {});
      throw error;
    }
    const reader = response.body.getReader();
    const abort = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    let received = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const chunk = await receive(() => reader.read());
        if (chunk.done) break;
        signal.throwIfAborted();
        received += chunk.value.length;
        if (received > size) throw new TransferError('Download exceeded expected length');
        await consume(chunk.value, signal);
        if (chunk.value.length) progressDeadline(timeout?.idleMs ?? 120_000);
      }
      signal.throwIfAborted();
      if (received !== size) throw new TransferError('Truncated download');
    } finally {
      signal.removeEventListener('abort', abort);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } finally {
    clearTimeout(timer!);
  }
}

type Consumer = (chunk: Uint8Array, signal: AbortSignal) => void | Promise<void>;
async function waitForRetry(milliseconds: number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await abortable(new Promise<void>(resolve => { timer = setTimeout(resolve, milliseconds); }), signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Compare equal public ranges once. Count only bytes from a valid response.
 * Never wait for a stalled peer after a sample completes or write probe bytes. */
export async function selectDownloadSource(
  preferred: DownloadSource,
  asset: { tag: string; name: string; size: number },
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<DownloadSource> {
  signal.throwIfAborted();
  if (asset.size < policy.minFileBytes) return preferred;
  const alternate = alternateReleaseChannel(preferred);
  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const timer = setTimeout(() => stop.abort(), policy.probeTimeoutMs);
  const sample = async (source: DownloadSource) => {
    let bytes = 0;
    try {
      await transferBytes(downloadUrl(source, asset.tag, asset.name), policy.probeBytes, active,
        fetcher, chunk => {
          bytes += chunk.length;
          if (bytes === policy.probeBytes) stop.abort();
        }, { range: { offset: 0, archiveSize: asset.size } });
    } catch {
      // A truncated or malformed response is not a usable sample. A timed-out
      // but still progressing stream can be compared over the shared window.
      if (!active.aborted) bytes = 0;
    }
    return bytes;
  };
  try {
    const [primary, mirror] = await Promise.all([sample(preferred), sample(alternate)]);
    signal.throwIfAborted();
    return preferMirror(primary, mirror) ? alternate : preferred;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

interface DownloadAsset {
  tag: string;
  binary: { name: string; size: number };
  source?: DownloadSource;
}

/** One archive, including any number of sequential differential gaps.
 * The selected source stays fixed unless a transport request fails. */
export class DownloadTransfer {
  private current: DownloadSource;
  private hasPrefix = false;
  private hasPrimaryBytes = false;
  private failovers = 0;

  constructor(
    private readonly release: DownloadAsset,
    private readonly fetcher: typeof fetch,
    private readonly signal: AbortSignal,
    private readonly timeout?: { connectMs: number; idleMs: number },
  ) {
    this.current = release.source ?? 'github';
  }

  get source() { return this.current; }

  // If the primary failed before its first byte, the mirror already supplied
  // the entire failed archive. A second full request to it would be redundant.
  get checksumRetry() {
    return this.hasPrimaryBytes ? alternateReleaseChannel(this.release.source ?? 'github') : undefined;
  }

  async read(offset: number, size: number, consume: Consumer, options: {
    beforeRead?: () => Promise<void>;
    beforeRetry?: () => Promise<void>;
    failover?: boolean;
  } = {}) {
    const total = this.release.binary.size;
    if (![offset, size, total].every(Number.isSafeInteger) ||
        offset < 0 || size <= 0 || offset + size > total)
      throw Error('Invalid download range');
    const full = offset === 0 && size === total;
    let committed = 0, opened = false, failures = 0;
    while (committed < size) {
      this.signal.throwIfAborted();
      const url = downloadUrl(this.current, this.release.tag, this.release.binary.name);
      try {
        await transferBytes(url, size - committed, this.signal, this.fetcher,
          async chunk => {
            // A network timeout must not interrupt a disk write between partial
            // writes. Only the owner can cancel the sink before we count the chunk.
            await consume(chunk, this.signal);
            committed += chunk.length;
            if (chunk.length) {
              if (this.current === (this.release.source ?? 'github')) this.hasPrimaryBytes = true;
              this.hasPrefix = true;
              failures = 0;
            }
          }, {
            timeout: this.timeout,
            range: full && !committed ? undefined : { offset: offset + committed, archiveSize: total },
            beforeRead: async () => {
              if (!opened) await options.beforeRead?.();
              opened = true;
            },
          });
        return;
      } catch (error) {
        this.signal.throwIfAborted();
        if (options.failover === false || !(error instanceof TransferError)) throw error;
        // All expected bytes reached the sink, but the stream ended abnormally
        // or sent extra data. There is no valid Range left to request.
        if (full && committed === size) {
          this.current = alternateReleaseChannel(this.current);
          error.restartFull = true;
        }
        // Let the platform handle an unusable first delta, or restart a refused resume.
        if ((!full && !this.hasPrefix) || committed === size || error.restartFull) throw error;
        failures++;
        // A temporary outage can recover without losing the prefix. Limit retries
        // even if a server sends a single byte before each reset.
        if (++this.failovers > 12 || failures > 7 ||
            (failures >= 2 && (!this.hasPrefix || !error.retryable))) throw error;
      }
      if (failures >= 2) await waitForRetry(1000 * 2 ** (failures - 2), this.signal);
      this.signal.throwIfAborted();
      await options.beforeRetry?.();
      this.current = alternateReleaseChannel(this.current);
    }
  }
}
