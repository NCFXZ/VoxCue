import { Provider, type AppUpdater, type ResolvedUpdateFileInfo } from 'electron-updater';
import {
  parseUpdateInfo,
  type ProviderRuntimeOptions,
} from 'electron-updater/out/providers/Provider';
import {
  latestPlatformRelease,
  manifestFile,
  manifestByteLimit,
  releaseAssetUrl,
  releasePageSize,
  releasePageLimit,
  releaseRepository,
  type ReleaseCandidate,
  type ReleaseTarget,
} from './releases';
import { platformUpdateInfo, type PlatformUpdateInfo } from './cache';
import { abortable } from '../cancellable';
import {
  alternateReleaseChannel,
  cnbReleaseIndex,
  readPublicText,
  resolveDownloadSource,
  type DownloadSource,
} from '../downloads';

export type ReleaseFetch = typeof fetch;

async function readPlatformRelease(
  target: ReleaseTarget,
  source: DownloadSource,
  signal: AbortSignal,
  fetcher: ReleaseFetch,
  pinned?: ReleaseCandidate,
) {
  let releases: unknown[] | undefined;
  if (source === 'cnb') {
    const index = JSON.parse(
      await readPublicText(fetcher, new URL(cnbReleaseIndex), signal, 2 * 1024 * 1024),
    );
    if (
      index?.schemaVersion !== 1 ||
      !Array.isArray(index.releases) ||
      index.releases.length >= releasePageSize * releasePageLimit
    )
      throw Error('Invalid CNB release index');
    releases = index.releases;
  }
  return latestPlatformRelease(target, async (page) => {
    if (releases) return releases.slice((page - 1) * releasePageSize, page * releasePageSize);
    const url = new URL(`https://api.github.com/repos/${releaseRepository}/releases`);
    url.searchParams.set('per_page', String(releasePageSize));
    url.searchParams.set('page', String(page));
    return JSON.parse(await readPublicText(fetcher, url, signal, 8 * 1024 * 1024));
  }, pinned);
}

async function readPlatformManifest(candidate: ReleaseCandidate, signal: AbortSignal, fetcher: ReleaseFetch,
  refresh?: (deadline?: AbortSignal) => Promise<ReleaseCandidate>) {
  const url = releaseAssetUrl(candidate, candidate.manifest);
  const raw = await readPublicText(fetcher, url, signal, manifestByteLimit);
  const metadata = parseUpdateInfo(raw, candidate.manifest, url);
  // An incorrect size in the first index must not poison an otherwise valid
  // mirror. Only the same release and filename may refresh this assertion.
  const file = Array.isArray(metadata.files) && metadata.files.find(item => item?.url === candidate.binary.name);
  if (refresh && metadata.version === candidate.version && file) {
    if (file.size !== candidate.binary.size) candidate = { ...await refresh(), source: candidate.source };
    else if (candidate.manifest === 'latest-mac.yml' && (['delta', 'olderDelta'] as const).some(field => {
      const plan = (file as Partial<Record<typeof field, { size: number }>>)[field];
      return plan && plan.size !== candidate[field]?.size;
    })) {
      // An optional plan cannot invalidate the independently signed full ZIP.
      const mirror = await refresh(AbortSignal.any([signal, AbortSignal.timeout(5000)])).catch(() => undefined);
      if (mirror?.binary.size === file.size) candidate = { ...mirror, source: candidate.source };
    }
  }
  const selected = manifestFile(metadata, candidate);
  signal.throwIfAborted();
  return { candidate, selected, metadata };
}

export type PlatformRelease = Awaited<ReturnType<typeof readPlatformManifest>>;

/** Once an index succeeds the other channel may only supply that same release. */
function releaseReader(target: ReleaseTarget, fetcher: ReleaseFetch) {
  let selected: ReleaseCandidate | undefined;
  return async (source: DownloadSource, signal: AbortSignal, repairIndex: boolean) => {
    const index = (deadline = signal) => readPlatformRelease(target, source, deadline, fetcher, selected);
    const refresh = selected && repairIndex ? index : undefined;
    if (!selected) {
      const candidate = await index();
      signal.throwIfAborted();
      selected = candidate;
    }
    return readPlatformManifest(source === 'cnb' ? { ...selected, source } : selected, signal, fetcher, refresh);
  };
}

/** Fixed public feed lookup shared by the independent platform installers. */
export function fetchPlatformUpdate(target: ReleaseTarget, lifetime: AbortSignal, fetcher: ReleaseFetch): Promise<PlatformRelease>;
export function fetchPlatformUpdate<T>(target: ReleaseTarget, lifetime: AbortSignal, fetcher: ReleaseFetch,
  authenticate: (release: PlatformRelease) => T): Promise<T>;
export async function fetchPlatformUpdate<T>(
  target: ReleaseTarget,
  lifetime: AbortSignal,
  fetcher: ReleaseFetch,
  authenticate?: (release: PlatformRelease) => T,
): Promise<PlatformRelease | T> {
  const preferred = await resolveDownloadSource(fetcher, lifetime);
  const lookup = releaseReader(target, fetcher);
  const read = async (source: DownloadSource) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(45000)]);
    const release = await lookup(source, signal, true);
    return authenticate ? authenticate(release) : release;
  };
  try {
    return await read(preferred);
  } catch {
    lifetime.throwIfAborted();
    return read(alternateReleaseChannel(preferred));
  }
}

// Electron net.fetch reports Chromium network errors. Never classify a generic
// rejection, HTTP response, TLS error or malformed feed as permission to install.
export function updateNetworkFailure(error: unknown) {
  if (!(error instanceof Error)) return;
  const code = (error.cause as NodeJS.ErrnoException | undefined)?.code ?? (error as NodeJS.ErrnoException).code;
  if (error.name === 'TimeoutError' || code === 'ETIMEDOUT' ||
      /^net::ERR_(?:CONNECTION_)?TIMED_OUT$/.test(error.message)) return 'timeout';
  if (/^net::ERR_(?:INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|NETWORK_CHANGED|CONNECTION_(?:RESET|CLOSED|REFUSED))$/.test(error.message) ||
      /^(?:ENETDOWN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED)$/.test(code ?? '')) return 'unreachable';
}

/** An explicit restart always consults the live feed, independently of the hourly cache. */
export async function fetchInstallUpdate<T>(
  target: ReleaseTarget,
  lifetime: AbortSignal,
  fetcher: ReleaseFetch,
  authenticate: (release: PlatformRelease) => T,
): Promise<T | undefined> {
  const end = performance.now() + 3000;
  async function attempt<R>(limitMs: number, run: (signal: AbortSignal) => Promise<R>) {
    lifetime.throwIfAborted();
    const remaining = Math.min(limitMs, Math.ceil(end - performance.now()));
    if (remaining <= 0) return;
    const stop = new AbortController();
    const signal = AbortSignal.any([lifetime, stop.signal]);
    const timer = setTimeout(() => stop.abort(), remaining);
    try {
      return await abortable(run(signal), signal);
    } catch (error) {
      lifetime.throwIfAborted();
      if (!stop.signal.aborted && !updateNetworkFailure(error)) throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const preferred = await attempt(500, signal => resolveDownloadSource(fetcher, signal)) ?? 'github';
  const lookup = releaseReader(target, fetcher);
  let failure: unknown;
  for (const source of [preferred, alternateReleaseChannel(preferred)]) {
    // Leave the mirror one third of the remaining time even if the first source hangs.
    const limit = source === preferred ? Math.ceil((end - performance.now()) * 2 / 3) : Infinity;
    try {
      // A size mismatch must fail closed. An extra index repair timing out
      // would otherwise turn an observed invalid manifest into an offline result.
      const release = await attempt(limit, signal => lookup(source, signal, false));
      lifetime.throwIfAborted();
      if (release) return authenticate(release);
    } catch (error) {
      lifetime.throwIfAborted();
      failure = error ?? Error('Invalid release');
    }
  }
  if (failure !== undefined) throw failure;
  return undefined;
}

/** Fixed public repository, native transport, stock downloader/hash/install behavior. */
export function platformReleaseProvider(
  target: ReleaseTarget,
  lifetime: AbortSignal,
  fetcher: ReleaseFetch,
  lookup?: () => Promise<PlatformUpdateInfo>,
  transferSource?: () => DownloadSource | undefined,
) {
  return class PlatformReleaseProvider extends Provider<PlatformUpdateInfo> {
    constructor(_options: unknown, _updater: AppUpdater, runtime: ProviderRuntimeOptions) {
      super({ ...runtime, isUseMultipleRangeRequest: false });
    }
    async getLatestVersion(): Promise<PlatformUpdateInfo> {
      if (lookup) return lookup();
      const { candidate, metadata } = await fetchPlatformUpdate(target, lifetime, fetcher);
      return platformUpdateInfo(candidate, metadata);
    }
    resolveFiles(info: PlatformUpdateInfo): ResolvedUpdateFileInfo[] {
      const file = manifestFile(info, info.selectedRelease);
      const source = transferSource?.();
      const release = source ? { ...info.selectedRelease, source } : info.selectedRelease;
      return [
        {
          url: releaseAssetUrl(release, file.url),
          info: { url: file.url, sha512: file.sha512, size: file.size },
        },
      ];
    }
  };
}
