import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { UpdateInfo } from 'electron-updater';
import { atomicFile } from '../atomicFile';
import {
  macDeltaName,
  macOlderDeltaBaseline,
  manifestFile,
  releaseCandidates,
  type ReleaseCandidate,
  type ReleaseTarget,
} from './releases';

export const updateInterval = 60 * 60 * 1000;
export interface PlatformUpdateInfo extends UpdateInfo {
  selectedRelease: ReleaseCandidate;
}

export function platformUpdateInfo(
  candidate: ReleaseCandidate,
  metadata: unknown,
): PlatformUpdateInfo {
  const selected = manifestFile(metadata, candidate);
  return {
    version: candidate.version,
    files: [{ url: selected.url, sha512: selected.sha512, size: selected.size }],
    path: selected.url,
    sha512: selected.sha512,
    releaseDate: new Date(candidate.publishedAt).toISOString(),
    releaseName: candidate.tag,
    ...(selected.minimumSystemVersion
      ? { minimumSystemVersion: selected.minimumSystemVersion }
      : {}),
    selectedRelease: candidate,
  };
}

/** Reapply the same platform/name/version/digest rules to local public metadata. */
export function validatePlatformUpdate(value: unknown, target: ReleaseTarget): PlatformUpdateInfo {
  const info = value as Partial<PlatformUpdateInfo> | null;
  const candidate = info?.selectedRelease;
  if (!candidate || !Number.isFinite(candidate.publishedAt) || !candidate.binary)
    throw Error('Invalid cached platform release');
  if (candidate.source !== undefined && candidate.source !== 'github' && candidate.source !== 'cnb')
    throw Error('Invalid cached download source');
  const { binary, delta, olderDelta } = candidate;
  const supplementalAssets = target === 'windows-x64'
    ? [{ name: binary.name + '.blockmap', size: 1, state: 'uploaded' }]
    : [
        ...(delta?.name === macDeltaName(binary.name) ? [{ ...delta, state: 'uploaded' }] : []),
        ...(typeof olderDelta?.name === 'string' && macOlderDeltaBaseline(binary.name, olderDelta.name)
          ? [{ ...olderDelta, state: 'uploaded' }]
          : []),
      ];
  const candidates = releaseCandidates(
    [
      {
        draft: false,
        prerelease: false,
        tag_name: candidate.tag,
        published_at: new Date(candidate.publishedAt).toISOString(),
        assets: [
          { name: candidate.manifest, size: 1, state: 'uploaded' },
          { ...binary, state: 'uploaded' },
          ...supplementalAssets,
        ],
      },
    ],
    target,
  );
  const selected = candidates.find(
    (entry) => entry.version === candidate.version && entry.manifest === candidate.manifest,
  );
  if (!selected) throw Error('Cached release does not belong to this platform');
  return platformUpdateInfo({ ...selected, ...(candidate.source ? { source: candidate.source } : {}) }, value);
}

interface DownloadFileIdentity {
  identity: string;
  slot?: string;
}
interface OwnedInstaller extends DownloadFileIdentity {
  info: PlatformUpdateInfo;
}
const validIdentity = (value?: DownloadFileIdentity) =>
  typeof value?.identity === 'string' && /^\d+\/\d+\/\d+$/.test(value.identity) &&
  (value.slot === undefined || (typeof value.slot === 'string' && /^[a-f0-9]{32}$/.test(value.slot)));

interface CacheState {
  schemaVersion: 1;
  target: ReleaseTarget;
  attemptedAt: number | null;
  attemptSucceeded: boolean;
  checkedAt: number | null;
  notBefore: number;
  info?: PlatformUpdateInfo;
  download?: PlatformUpdateInfo;
  /** Identity of the exclusively created stock temp file for this download. */
  partial?: DownloadFileIdentity;
  ownedInstallers?: OwnedInstaller[];
  completed?: PlatformUpdateInfo;
}
const validTime = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= 8_640_000_000_000_000;

/** Local state only; a failed durable attempt write must never start a request. */
export class UpdateCache {
  private state: CacheState;
  private fault?: Error;
  private retryRead = false;
  private saving = Promise.resolve();
  private checking?: Promise<PlatformUpdateInfo>;
  readonly file: string;
  private readonly directory: string;
  constructor(
    directory: string,
    readonly target: ReleaseTarget,
    private readonly validate: typeof validatePlatformUpdate = validatePlatformUpdate,
  ) {
    this.directory = path.resolve(directory);
    this.file = path.join(this.directory, 'release-cache.json');
    this.state = {
      schemaVersion: 1,
      target,
      attemptedAt: null,
      attemptSucceeded: false,
      checkedAt: null,
      notBefore: 0,
    };
    this.readState();
  }
  private readState() {
    const { target } = this;
    this.retryRead = false;
    this.fault = undefined;
    try {
      try {
        const directory = lstatSync(this.directory);
        if (!directory.isDirectory() || directory.isSymbolicLink())
          throw Error('Unsafe update cache directory');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const file = lstatSync(this.file);
      if (!file.isFile() || file.isSymbolicLink() || file.size > 256 * 1024)
        throw Error('Invalid update cache file');
      const value = JSON.parse(readFileSync(this.file, 'utf8')) as CacheState;
      if (
        value?.schemaVersion !== 1 ||
        value.target !== target ||
        typeof value.attemptSucceeded !== 'boolean' ||
        (value.attemptedAt !== null && !validTime(value.attemptedAt)) ||
        (value.checkedAt !== null && !validTime(value.checkedAt)) ||
        !validTime(value.notBefore)
      )
        throw Error('Invalid update cache');
      this.state = {
        schemaVersion: 1,
        target,
        attemptedAt: value.attemptedAt,
        attemptSucceeded: value.attemptSucceeded,
        checkedAt: value.checkedAt,
        notBefore: value.notBefore,
        ...(value.info ? { info: this.validate(value.info, target) } : {}),
        ...(value.download ? { download: this.validate(value.download, target) } : {}),
        ...(value.download && validIdentity(value.partial) ? { partial: value.partial } : {}),
        ...(value.completed ? { completed: this.validate(value.completed, target) } : {}),
      };
      if (target === 'windows-x64' && Array.isArray(value.ownedInstallers) && value.ownedInstallers.length <= 64) {
        this.state.ownedInstallers = [];
        for (const item of value.ownedInstallers) {
          if (!validIdentity(item)) continue;
          try {
            this.state.ownedInstallers.push({ identity: item.identity, slot: item.slot, info: this.validate(item.info, target) });
          } catch { /* An untrusted cleanup record grants no ownership. */ }
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.fault = Error('Update cache is unavailable or invalid');
        this.retryRead = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'EAGAIN';
      }
    }
  }
  private save(state = this.state) {
    if (this.fault) return Promise.reject(this.fault);
    const value = JSON.stringify(state);
    const job = this.saving
      .catch(() => {})
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        const directory = await lstat(this.directory);
        if (!directory.isDirectory() || directory.isSymbolicLink())
          throw Error('Unsafe update cache directory');
        await atomicFile(this.file, value);
      });
    this.saving = job;
    return job;
  }
  latest(force: boolean, load: () => Promise<PlatformUpdateInfo>) {
    if (this.checking) return this.checking;
    this.checking = (async () => {
      if (this.fault) throw this.fault;
      const now = Date.now();
      const attemptedAt = this.state.attemptedAt;
      if (
        !force &&
        attemptedAt !== null &&
        (now < attemptedAt || now - attemptedAt < updateInterval)
      ) {
        if (this.state.attemptSucceeded && this.state.info)
          return this.validate(this.state.info, this.target);
        throw Error('The previous update check failed; retry after the hourly interval');
      }
      this.state.attemptedAt = now;
      this.state.attemptSucceeded = false;
      if (force) this.state.notBefore = 0;
      await this.save();
      const info = this.validate(await load(), this.target);
      const result = { ...this.state, info, checkedAt: Date.now(), attemptSucceeded: true };
      await this.save(result);
      this.state = result;
      return info;
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }
  lastCheckedAt() {
    return this.state.checkedAt;
  }
  info() {
    return this.state.info && this.validate(this.state.info, this.target);
  }
  journal() {
    if (this.retryRead) {
      this.readState();
      if (this.fault) throw this.fault;
    }
    return this.state.download && this.validate(this.state.download, this.target);
  }
  completed() {
    return this.state.completed && this.validate(this.state.completed, this.target);
  }
  async completeDownload(info: PlatformUpdateInfo) {
    const state = { ...this.state, completed: this.validate(info, this.target) };
    delete state.download;
    delete state.partial;
    await this.save(state);
    this.state = state;
  }
  automaticAllowed() {
    return !this.fault && !this.state.download && Date.now() >= this.state.notBefore;
  }
  async beginDownload(info: PlatformUpdateInfo) {
    this.state.download = this.validate(info, this.target);
    delete this.state.partial;
    await this.save();
  }
  partialIdentity() {
    return this.state.partial;
  }
  async recordPartial(identity: string, slot?: string) {
    if (!this.state.download) throw Error('Missing update download journal');
    this.state.partial = { identity, slot };
    await this.save();
  }
  async deferAutomaticDownload() {
    this.state.notBefore = Math.max(this.state.notBefore, Date.now() + updateInterval);
    await this.save();
  }
  ownedInstallers(): readonly OwnedInstaller[] {
    return this.state.ownedInstallers ?? [];
  }
  async forgetInstallers(retired: Set<string>) {
    if (!retired.size) return;
    const retained = this.ownedInstallers().filter(item => !retired.has(item.identity));
    await this.save({ ...this.state, ownedInstallers: retained });
    this.state.ownedInstallers = retained;
  }
  async clearJournal(rememberInstaller = false) {
    const state = { ...this.state };
    if (rememberInstaller && this.target === 'windows-x64' && state.download && state.partial) {
      const item = { ...state.partial, info: state.download };
      const previous = this.ownedInstallers().filter(entry =>
        entry.info.path !== item.info.path || entry.slot !== item.slot);
      // Only a newly created, journaled transfer can enter this inventory.
      if (previous.length < 64) state.ownedInstallers = [...previous, item];
    }
    delete state.download;
    delete state.partial;
    await this.save(state);
    this.state.ownedInstallers = state.ownedInstallers;
    delete this.state.download;
    delete this.state.partial;
  }
}
