import { lstatSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { UpdateInfo } from 'electron-updater';
import { atomicFile } from '../atomicFile';
import { abortable } from '../cancellable';
import {
  macDeltaName,
  macOlderDeltaBaseline,
  manifestFile,
  releaseCandidates,
  type ReleaseCandidate,
  type ReleaseTarget,
} from './releases';

export const updateInterval = 60 * 60 * 1000;
const cacheByteLimit = 256 * 1024;
const inventoryHash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface PlatformUpdateInfo extends UpdateInfo {
  selectedRelease: ReleaseCandidate;
}

/** Compare the authenticated package, independent of mirror, date and optional delta plans. */
export function sameUpdatePackage(a: PlatformUpdateInfo, b: PlatformUpdateInfo) {
  const archiveSignature = (info: PlatformUpdateInfo) =>
    (info.files[0] as { edSignature?: string }).edSignature;
  return a.version === b.version && a.path === b.path && a.sha512 === b.sha512 &&
    a.selectedRelease.binary.size === b.selectedRelease.binary.size &&
    a.minimumSystemVersion === b.minimumSystemVersion && archiveSignature(a) === archiveSignature(b);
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
  typeof value?.identity === 'string' && /^\d{1,20}\/\d{1,20}\/\d{1,20}$/.test(value.identity) &&
  (value.slot === undefined || (typeof value.slot === 'string' && /^[a-f0-9]{32}$/.test(value.slot)));

interface CacheState {
  schemaVersion: 1;
  target: ReleaseTarget;
  attemptedAt: number | null;
  attemptSucceeded: boolean;
  checkedAt: number | null;
  notBefore: number;
  info?: PlatformUpdateInfo;
  /** A lost install-check result must not restore the preceding offer on restart. */
  installCheckPending?: true;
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
  private damaged?: { bytes?: Buffer; dev: bigint; ino: bigint; size: bigint; ctimeNs: bigint };
  private retryRead = false;
  private saving = Promise.resolve();
  private checking?: Promise<PlatformUpdateInfo>;
  private refresh?: AbortController;
  private rechecking = false;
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
    this.damaged = undefined;
    try {
      try {
        const directory = lstatSync(this.directory);
        if (!directory.isDirectory() || directory.isSymbolicLink())
          throw Error('Unsafe update cache directory');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const file = lstatSync(this.file, { bigint: true });
      if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n)
        throw Error('Invalid update cache file');
      const { dev, ino, size, ctimeNs } = file;
      if (size > cacheByteLimit) {
        this.damaged = { dev, ino, size, ctimeNs };
        throw Error('Oversized update cache file');
      }
      const bytes = readFileSync(this.file);
      this.damaged = { bytes, dev, ino, size, ctimeNs };
      const value = JSON.parse(bytes.toString('utf8')) as CacheState;
      if (
        value?.schemaVersion !== 1 ||
        value.target !== target ||
        typeof value.attemptSucceeded !== 'boolean' ||
        (value.installCheckPending !== undefined && value.installCheckPending !== true) ||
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
        ...(value.installCheckPending && { installCheckPending: true }),
        ...(value.info ? { info: this.validate(value.info, target) } : {}),
        ...(value.download ? { download: this.validate(value.download, target) } : {}),
        ...(value.download && validIdentity(value.partial) ? { partial: value.partial } : {}),
        ...(value.completed ? { completed: this.validate(value.completed, target) } : {}),
      };
      if (target === 'windows-x64' && Array.isArray(value.ownedInstallers)) {
        this.state.ownedInstallers = [];
        for (const item of value.ownedInstallers) {
          if (!validIdentity(item)) continue;
          try {
            this.state.ownedInstallers.push({ identity: item.identity, slot: item.slot, info: this.validate(item.info, target) });
          } catch { /* An untrusted cleanup record grants no ownership. */ }
        }
      }
      this.damaged = undefined;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.fault = Error('Update cache is unavailable or invalid');
        this.retryRead = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'EAGAIN';
      }
    }
  }
  private async preserveDamagedCache() {
    const damaged = this.damaged;
    if (!damaged) return;
    const directory = await lstat(this.directory);
    if (!directory.isDirectory() || directory.isSymbolicLink()) return;
    const file = await lstat(this.file, { bigint: true });
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1n || !file.ino ||
        file.dev !== damaged.dev || file.ino !== damaged.ino || file.size !== damaged.size ||
        file.ctimeNs !== damaged.ctimeNs || (damaged.bytes && !(await readFile(this.file)).equals(damaged.bytes))) return;
    // Preserve rejected metadata without deriving any deletion authority from it.
    await rename(this.file, this.file + '.' + randomUUID() + '.recovery');
    this.damaged = undefined;
    this.fault = undefined;
  }
  private async archiveInventory(items: OwnedInstaller[]) {
    const page = JSON.stringify(items);
    if (Buffer.byteLength(page) <= cacheByteLimit) {
      // A retry cannot assume that a previously published page still belongs to us.
      const file = 'installers-' + inventoryHash(page) + '-' + randomUUID().replaceAll('-', '') + '.json';
      return atomicFile(path.join(this.directory, file), page);
    }
    // Revalidating compact legacy metadata can expand it into several pages.
    if (items.length < 2) throw Error('Installer receipt too large');
    const middle = Math.floor(items.length / 2);
    await this.archiveInventory(items.slice(0, middle));
    await this.archiveInventory(items.slice(middle));
  }
  private save(state = this.state) {
    if (this.fault) return Promise.reject(this.fault);
    let value = JSON.stringify(state);
    let archive: OwnedInstaller[] | undefined;
    // Persist older receipts before removing them from the active journal.
    // If interrupted, duplicates are harmless: collection checks file identity.
    if (Buffer.byteLength(value) > cacheByteLimit && state.ownedInstallers?.length) {
      archive = state.ownedInstallers;
      value = JSON.stringify({ ...state, ownedInstallers: [] });
    }
    if (Buffer.byteLength(value) > cacheByteLimit) return Promise.reject(Error('Update cache size exceeded'));
    const job = this.saving
      .catch(() => {})
      .then(async () => {
        await mkdir(path.dirname(this.file), { recursive: true });
        const directory = await lstat(this.directory);
        if (!directory.isDirectory() || directory.isSymbolicLink())
          throw Error('Unsafe update cache directory');
        if (archive) await this.archiveInventory(archive);
        await atomicFile(this.file, value);
        if (archive) state.ownedInstallers = [];
      });
    this.saving = job;
    return job;
  }
  /** Refresh only public metadata. Leave native installer state alone until
   * the service accepts a changed offer. Normal cache TTL and backoff apply. */
  async refreshDownloaded(current: PlatformUpdateInfo, signal: AbortSignal,
    load: (active: AbortSignal) => Promise<PlatformUpdateInfo>) {
    signal.throwIfAborted();
    const controller = this.refresh ??= new AbortController();
    const active = AbortSignal.any([signal, controller.signal]);
    try {
      const info = await this.latest(false, async () => {
        active.throwIfAborted();
        return abortable(load(active), active);
      });
      active.throwIfAborted();
      if (!sameUpdatePackage(info, current)) return info.version;
    } finally {
      if (this.refresh === controller) this.refresh = undefined;
    }
  }
  private async publishCheck(info: PlatformUpdateInfo) {
    const result = { ...this.state, info, checkedAt: Date.now(), attemptSucceeded: true };
    delete result.installCheckPending;
    await this.save(result);
    this.state = result;
    return info;
  }
  private async retainPreviousOffer() {
    const result = { ...this.state };
    delete result.installCheckPending;
    await this.save(result);
    this.state = result;
  }
  /** Only a transport timeout or offline result can return undefined from lookup.
   * A changed offer takes effect before the old confirmation can be used again. */
  async recheckInstall(downloaded: PlatformUpdateInfo, signal: AbortSignal,
    lookup: () => Promise<PlatformUpdateInfo | undefined>): Promise<string | undefined> {
    signal.throwIfAborted();
    if (this.rechecking) throw Error('Installation check already in progress');
    this.rechecking = true;
    try {
      // Preempt the background fetch, but let an already committed response finish saving.
      this.refresh?.abort();
      await this.checking?.catch(() => {});
      signal.throwIfAborted();
      const current = this.validate(downloaded, this.target);
      const prior = this.info() ?? this.completed();
      if (prior && !sameUpdatePackage(prior, current)) return prior.version;
      const attempt: CacheState = { ...this.state, attemptedAt: Date.now(), attemptSucceeded: false,
        installCheckPending: true };
      await this.save(attempt);
      this.state = attempt;
      let fresh: PlatformUpdateInfo | undefined;
      let offline = false;
      try {
        signal.throwIfAborted();
        fresh = await abortable(lookup(), signal);
        offline = fresh === undefined;
      } finally {
        if (prior && (signal.aborted || offline)) await this.retainPreviousOffer();
      }
      signal.throwIfAborted();
      if (fresh === undefined) {
        if (!prior) throw Error('No confirmed local update to install offline');
        return;
      }
      const info = await this.publishCheck(this.validate(fresh, this.target));
      signal.throwIfAborted();
      if (!sameUpdatePackage(info, current)) return info.version;
    } finally {
      this.rechecking = false;
    }
  }
  latest(force: boolean, load: () => Promise<PlatformUpdateInfo>) {
    if (this.rechecking) return Promise.reject(Error('Installation check already in progress'));
    if (this.checking) return this.checking;
    this.checking = (async () => {
      if (this.fault) {
        const fault = this.fault;
        await this.preserveDamagedCache().catch(() => {});
        // The failed check must never start a request. A later check can create
        // the new attempt journal only after quarantine succeeds.
        throw fault;
      }
      const now = Date.now();
      const attemptedAt = this.state.attemptedAt;
      if (
        !force && !this.state.installCheckPending &&
        attemptedAt !== null &&
        (now < attemptedAt || now - attemptedAt < updateInterval)
      ) {
        if (this.state.attemptSucceeded && this.state.info)
          return this.validate(this.state.info, this.target);
        throw Error('The previous update check failed; retry after the hourly interval');
      }
      this.state.attemptedAt = now;
      this.state.attemptSucceeded = false;
      // Recovery bypasses the metadata TTL, not a cancelled download's cooldown.
      if (force && !this.state.installCheckPending) this.state.notBefore = 0;
      // A background refresh can discover a withdrawal just before the user
      // clicks install. Only a failed lookup may release the preceding offer.
      // A failed publication must keep the guard across process restarts.
      const guard = !!this.refresh && !this.state.installCheckPending;
      if (guard) this.state.installCheckPending = true;
      await this.save();
      let info: PlatformUpdateInfo;
      try {
        info = this.validate(await load(), this.target);
      } catch (error) {
        if (guard) await this.retainPreviousOffer();
        throw error;
      }
      return this.publishCheck(info);
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }
  lastCheckedAt() {
    return this.state.checkedAt;
  }
  info() {
    if (this.state.installCheckPending) return;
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
    if (this.state.installCheckPending) return;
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
    const state = { ...this.state, download: this.validate(info, this.target) };
    delete state.partial;
    await this.save(state);
    this.state = state;
  }
  partialIdentity() {
    return this.state.partial;
  }
  async recordPartial(identity: string, slot?: string) {
    if (!this.state.download) throw Error('Missing update download journal');
    const state = { ...this.state, partial: { identity, slot } };
    await this.save(state);
    this.state = state;
  }
  async deferAutomaticDownload() {
    this.state.notBefore = Math.max(this.state.notBefore, Date.now() + updateInterval);
    await this.save();
  }
  ownedInstallers(): readonly OwnedInstaller[] {
    return this.state.ownedInstallers ?? [];
  }
  async rememberLegacyInstaller(info: PlatformUpdateInfo, identity: string) {
    const item = { info: this.validate(info, this.target), identity };
    if (this.target !== 'windows-x64' || !validIdentity(item) || !('voxcueSignature' in item.info))
      throw Error('Invalid legacy Windows installer receipt');
    // Keep the proof on the next check write even if this first save fails.
    this.state.ownedInstallers = [...this.ownedInstallers(), item];
    await this.save();
  }
  async collectArchived(signal: AbortSignal, collect: (items: OwnedInstaller[]) => Promise<Set<string>>) {
    if (this.fault || this.target !== 'windows-x64') return;
    const directory = await lstat(this.directory).catch(() => undefined);
    if (!directory?.isDirectory() || directory.isSymbolicLink()) return;
    for (const name of await readdir(this.directory)) {
      const match = /^installers-([a-f0-9]{64})-[a-f0-9]{32}\.json$/.exec(name);
      if (!match) continue;
      signal.throwIfAborted();
      try {
        const file = path.join(this.directory, name);
        const before = await lstat(file, { bigint: true });
        if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || !before.ino || before.size > cacheByteLimit) continue;
        const raw = await readFile(file, 'utf8');
        if (inventoryHash(raw) !== match[1]) continue;
        const rows: OwnedInstaller[] = JSON.parse(raw);
        if (!Array.isArray(rows) || !rows.length || !rows.every(validIdentity)) continue;
        for (const row of rows) row.info = this.validate(row.info, this.target);
        const retired = await collect(rows);
        if (!rows.every(row => retired.has(row.identity))) continue;
        const after = await lstat(file, { bigint: true });
        if (before.dev === after.dev && before.ino === after.ino && before.ctimeNs === after.ctimeNs &&
            after.nlink === 1n && after.isFile() && !after.isSymbolicLink()) await unlink(file);
      } catch {
        signal.throwIfAborted(); // A damaged or busy page cannot invalidate other receipts.
      }
    }
  }
  async forgetInstallers(retired: Set<string>) {
    if (!retired.size) return;
    const retained = this.ownedInstallers().filter(item => !retired.has(item.identity));
    const state = { ...this.state, ownedInstallers: retained };
    await this.save(state);
    this.state.ownedInstallers = state.ownedInstallers;
  }
  async clearJournal(rememberInstaller = false) {
    const state = { ...this.state };
    if (rememberInstaller && this.target === 'windows-x64' && state.download && state.partial) {
      const item = { ...state.partial, info: state.download };
      const previous = this.ownedInstallers().filter(entry =>
        entry.info.path !== item.info.path || entry.slot !== item.slot);
      // Only a newly created, journaled transfer can enter this inventory.
      state.ownedInstallers = [...previous, item];
    }
    delete state.download;
    delete state.partial;
    await this.save(state);
    this.state.ownedInstallers = state.ownedInstallers;
    delete this.state.download;
    delete this.state.partial;
  }
}
