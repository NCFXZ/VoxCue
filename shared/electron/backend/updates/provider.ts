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
  });
}

async function readPlatformManifest(candidate: ReleaseCandidate, signal: AbortSignal, fetcher: ReleaseFetch) {
  const url = releaseAssetUrl(candidate, candidate.manifest);
  const raw = await readPublicText(fetcher, url, signal, manifestByteLimit);
  const metadata = parseUpdateInfo(raw, candidate.manifest, url);
  const selected = manifestFile(metadata, candidate);
  signal.throwIfAborted();
  return { candidate, selected, metadata };
}

type PlatformRelease = Awaited<ReturnType<typeof readPlatformManifest>>;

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
  let selected: ReleaseCandidate | undefined;
  const read = async (source: DownloadSource) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(45000)]);
    // Once a release has been selected, the mirror may only supply that same
    // version, manifest and asset. A failed index can still use the other index.
    selected ??= await readPlatformRelease(target, source, signal, fetcher);
    const release = await readPlatformManifest(source === 'cnb' ? { ...selected, source } : selected, signal, fetcher);
    return authenticate ? authenticate(release) : release;
  };
  try {
    return await read(preferred);
  } catch {
    lifetime.throwIfAborted();
    return read(alternateReleaseChannel(preferred));
  }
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
