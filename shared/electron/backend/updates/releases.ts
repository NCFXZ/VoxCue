import { compareVersions, stableVersionPattern, versionParts } from '../../contracts/versions';
import { downloadUrl, type DownloadSource } from '../downloads';
export { compareVersions } from '../../contracts/versions';
export { releaseRepository } from '../downloads';

export type ReleaseTarget = 'windows-x64' | 'macos-arm64';
export const releasePageSize = 100;
export const releasePageLimit = 10;
export const manifestByteLimit = 128 * 1024;
export const macArchiveByteLimit = 2 * 1024 ** 3;
export const macDeltaCopyLimit = 64;
const macDeltaSuffix = '.delta.json';
const macOlderDeltaPrefix = (archive: string) => archive + '.from-';
export const macDeltaName = (archive: string, baselineVersion?: string) =>
  (baselineVersion === undefined ? archive : macOlderDeltaPrefix(archive) + baselineVersion) +
  macDeltaSuffix;

export function releaseTarget(platform: string, arch: string): ReleaseTarget | undefined {
  if (platform === 'win32' && arch === 'x64') return 'windows-x64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  return undefined;
}

interface ReleaseAsset {
  name: string;
  size: number;
}
export interface ReleaseCandidate {
  source?: DownloadSource;
  version: string;
  tag: string;
  publishedAt: number;
  manifest: string;
  binary: ReleaseAsset;
  delta?: ReleaseAsset;
  olderDelta?: ReleaseAsset;
}
export interface MacDeltaFile {
  url: string;
  size: number;
  sha512: string;
  base: { version: string; size: number; sha512: string };
  signature: string;
}
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function macOlderDeltaBaseline(archive: string, asset: string) {
  const prefix = macOlderDeltaPrefix(archive);
  if (!asset.startsWith(prefix) || !asset.endsWith(macDeltaSuffix)) return;
  const version = asset.slice(prefix.length, -macDeltaSuffix.length);
  try {
    versionParts(version);
    return version;
  } catch {
    return;
  }
}

/** Explicit artifact names distinguish platform/architecture; titles and Latest are irrelevant. */
export function releaseCandidates(value: unknown, target: ReleaseTarget): ReleaseCandidate[] {
  if (!Array.isArray(value) || value.length > releasePageSize) throw Error('Invalid release page');
  const manifest = target === 'windows-x64' ? 'latest.yml' : 'latest-mac.yml';
  const binaryPattern = new RegExp(
    target === 'windows-x64'
      ? '^VoxCue-Setup-(' + stableVersionPattern + ')-x64\\.exe$'
      : '^VoxCue-(' + stableVersionPattern + ')-arm64\\.zip$',
  );
  const candidates: ReleaseCandidate[] = [];
  for (const release of value) {
    if (
      !record(release) ||
      release.draft !== false ||
      release.prerelease !== false ||
      typeof release.tag_name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/.test(release.tag_name) ||
      typeof release.published_at !== 'string' ||
      !Number.isFinite(Date.parse(release.published_at)) ||
      !Array.isArray(release.assets) ||
      release.assets.length > 1000
    )
      continue;
    const assets = new Map<string, ReleaseAsset>();
    let duplicate = false;
    for (const asset of release.assets) {
      if (
        !record(asset) ||
        asset.state !== 'uploaded' ||
        typeof asset.name !== 'string' ||
        asset.name.length > 200 ||
        typeof asset.size !== 'number' ||
        !Number.isSafeInteger(asset.size) ||
        asset.size <= 0
      )
        continue;
      if (assets.has(asset.name)) duplicate = true;
      assets.set(asset.name, { name: asset.name, size: asset.size });
    }
    const metadata = assets.get(manifest);
    if (duplicate || !metadata || metadata.size > manifestByteLimit) continue;
    for (const binary of assets.values()) {
      const match = binaryPattern.exec(binary.name);
      if (!match || (target === 'windows-x64' && !assets.has(binary.name + '.blockmap'))) continue;
      try {
        versionParts(match[1]);
      } catch {
        continue;
      }
      const delta = target === 'macos-arm64' ? assets.get(macDeltaName(binary.name)) : undefined;
      const olderDeltas = target === 'macos-arm64'
        ? [...assets.values()].filter((asset) => {
            if (asset.size > manifestByteLimit) return false;
            const baseline = macOlderDeltaBaseline(binary.name, asset.name);
            return baseline !== undefined && compareVersions(baseline, match[1]) < 0;
          })
        : [];
      candidates.push({
        version: match[1],
        tag: release.tag_name,
        publishedAt: Date.parse(release.published_at),
        manifest,
        binary,
        ...(delta && delta.size <= manifestByteLimit ? { delta } : {}),
        ...(olderDeltas.length === 1 ? { olderDelta: olderDeltas[0] } : {}),
      });
    }
  }
  return candidates;
}

/** The optional Mac byte-range plan belongs to the same release as the full ZIP. */
export function macDeltaFile(
  metadata: unknown,
  candidate: ReleaseCandidate,
  field: 'delta' | 'olderDelta' = 'delta',
): MacDeltaFile | undefined {
  if (candidate.manifest !== 'latest-mac.yml') return;
  const archive = manifestFile(metadata, candidate);
  const raw = (metadata as { files: Array<Record<string, unknown>> }).files.find(file => file.url === archive.url)!;
  const value = raw[field], asset = candidate[field];
  if (value === undefined) return;
  if (!record(value) || !record(value.base) || !asset ||
      typeof value.base.version !== 'string' || compareVersions(value.base.version, candidate.version) >= 0 ||
      value.url !== macDeltaName(archive.url, field === 'olderDelta' ? value.base.version : undefined) ||
      value.url !== asset.name ||
      value.size !== asset.size || !Number.isSafeInteger(value.size) ||
      asset.size <= 0 || asset.size > manifestByteLimit ||
      typeof value.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value.sha512) ||
      typeof value.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value.signature) ||
      typeof value.base.size !== 'number' || !Number.isSafeInteger(value.base.size) ||
      value.base.size <= 0 || value.base.size > macArchiveByteLimit ||
      typeof value.base.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value.base.sha512))
    throw Error('Invalid Mac differential metadata');
  return {
    url: value.url as string,
    size: asset.size,
    sha512: value.sha512,
    base: { version: value.base.version, size: value.base.size, sha512: value.base.sha512 },
    signature: value.signature,
  };
}

export function releaseAssetUrl(candidate: ReleaseCandidate, name: string) {
  return downloadUrl(candidate.source ?? 'github', candidate.tag, name);
}

/** Never claim an older page is latest if pagination cannot finish. */
export async function latestPlatformRelease(
  target: ReleaseTarget,
  readPage: (page: number) => Promise<unknown>,
  pinned?: ReleaseCandidate,
): Promise<ReleaseCandidate> {
  const candidates: ReleaseCandidate[] = [];
  for (let page = 1; page <= releasePageLimit; page++) {
    const value = await readPage(page);
    candidates.push(...releaseCandidates(value, target));
    if ((value as unknown[]).length < releasePageSize) {
      if (pinned) {
        const same = candidates.filter(item => item.tag === pinned.tag && item.version === pinned.version &&
          item.binary.name === pinned.binary.name && item.manifest === pinned.manifest);
        if (same.length !== 1) throw Error('Mirror release changed');
        return same[0];
      }
      candidates.sort(
        (a, b) =>
          compareVersions(b.version, a.version) ||
          b.publishedAt - a.publishedAt ||
          a.tag.localeCompare(b.tag),
      );
      if (!candidates.length) throw Error('No complete stable release for this platform');
      return candidates[0];
    }
  }
  throw Error('Release pagination limit exceeded');
}

/** Project only the selected native file; remote manifests cannot supply other URLs/packages. */
export function manifestFile(value: unknown, candidate: ReleaseCandidate) {
  if (
    !record(value) ||
    value.version !== candidate.version ||
    !Array.isArray(value.files) ||
    value.files.length < 1 ||
    value.files.length > 20
  )
    throw Error('Invalid platform update manifest');
  versionParts(value.version as string);
  const matches = value.files.filter((file) => record(file) && file.url === candidate.binary.name);
  if (matches.length !== 1) throw Error('Platform update artifact is missing or ambiguous');
  const file = matches[0] as Record<string, unknown>;
  if (
    typeof file.sha512 !== 'string' ||
    !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) ||
    Buffer.from(file.sha512, 'base64').length !== 64 ||
    file.size !== candidate.binary.size
  )
    throw Error('Invalid platform update checksum or size');
  if (
    value.minimumSystemVersion !== undefined &&
    (typeof value.minimumSystemVersion !== 'string' ||
      value.minimumSystemVersion.length > 40 ||
      !/^\d+(?:\.\d+){0,3}$/.test(value.minimumSystemVersion))
  )
    throw Error('Invalid minimum system version');
  return {
    url: candidate.binary.name,
    sha512: file.sha512,
    size: candidate.binary.size,
    minimumSystemVersion: value.minimumSystemVersion as string | undefined,
  };
}
