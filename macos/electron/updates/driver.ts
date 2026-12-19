import { app, net } from 'electron';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { readFileSync, type Stats } from 'node:fs';
import { link, lstat, mkdir, realpath, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { UpdateDriver } from '../../../shared/electron/backend/updates/service';
import type { UpdateCheckSource, UpdateDownloadMethod } from '../../../shared/electron/contracts/telemetryOperations';
import { fetchInstallUpdate, fetchPlatformUpdate, type PlatformRelease, type ReleaseFetch } from '../../../shared/electron/backend/updates/provider';
import { resolveDownloadSource } from '../../../shared/electron/backend/downloads';
import {
  UpdateCache,
  platformUpdateInfo,
  sameUpdatePackage,
  validatePlatformUpdate,
  type PlatformUpdateInfo,
} from '../../../shared/electron/backend/updates/cache';
import {
  compareVersions,
  releaseRepository,
} from '../../../shared/electron/backend/updates/releases';
import { signedMacUpdate, type SignedMacUpdate, publicUpdateKey } from './manifest';
import {
  CorruptArchive, downloadArchive, partialIdentity, sameArchiveVersion, UnsafeArchive, verifyDownload,
} from './download';
import { DownloadTransfer, selectDownloadSource, TransferError } from '../../../shared/electron/backend/transfer';
import { downloadDifferential } from './differential';
import { installFeed } from './install-feed';
import { localArchivePath, MacArchiveOwnership } from './archives';

interface NativeInstaller {
  begin(url: string, callback: (event: { type: string; message?: string }) => void): void;
  commit(): void;
  cancel(): void;
}
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const unsafeArchive = (error: unknown) => error instanceof UnsafeArchive ||
  ['ELOOP', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
type VerifiedArchive = { info: PlatformUpdateInfo; stat: Stats; file: string; slot?: string };
type LocalUpdateInfo = PlatformUpdateInfo & { archiveSlot?: string; archiveIdentity?: string };
const exists = (file: string) => lstat(file).then(() => true, error => {
  if (absent(error)) return false;
  throw error;
});

export class MacUpdateDriver extends EventEmitter implements UpdateDriver {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowDowngrade = false;
  allowPrerelease = false;
  private lifetime = new AbortController();
  private readonly cache: UpdateCache;
  private readonly directory: string;
  private readonly ownership: MacArchiveOwnership;
  private selected?: PlatformUpdateInfo;
  private update?: SignedMacUpdate;
  private archive?: string;
  private checkedArchive?: VerifiedArchive;
  private feed?: Awaited<ReturnType<typeof installFeed>>;
  private committed = false;
  private installing = false;
  private disposed = false;
  private checking?: Promise<{ cancellationToken: { cancel(): void } }>;
  private checkSource: UpdateCheckSource = 'unknown';
  private downloading?: Promise<void>;
  private restoring?: Promise<boolean>;
  private recovering?: Promise<void>;
  private installation?: Promise<void>;
  private disposing?: Promise<void>;
  constructor(
    private publicKey: string,
    private native: NativeInstaller,
    private cacheDirectory: string,
  ) {
    super();
    publicUpdateKey(publicKey);
    this.cacheDirectory = path.resolve(cacheDirectory);
    this.directory = path.join(this.cacheDirectory, 'archives');
    this.ownership = new MacArchiveOwnership(this.cacheDirectory, publicKey);
    this.cache = new UpdateCache(this.cacheDirectory, 'macos-arm64', (value, target) =>
      this.normalizeAuthenticatedInfo(validatePlatformUpdate(value, target), value, true),
    );
  }
  private normalizeAuthenticatedInfo(info: PlatformUpdateInfo, metadata: unknown, local = false) {
    const update = signedMacUpdate(metadata, info.selectedRelease, this.publicKey);
    const raw = (metadata as { files: Array<Record<string, unknown>> }).files.find(
      (file) => file.url === update.url,
    )!;
    const slot = local ? (metadata as LocalUpdateInfo).archiveSlot : undefined;
    const identity = local ? (metadata as LocalUpdateInfo).archiveIdentity : undefined;
    if (slot !== undefined) this.file(info, slot); // Validate the local-only slot before use.
    if (identity !== undefined && (typeof identity !== 'string' || !/^\d{1,20}\/\d{1,20}\/\d{1,20}$/.test(identity)))
      throw Error('Invalid Mac archive identity');
    return { ...info, ...(slot ? { archiveSlot: slot } : {}), ...(identity ? { archiveIdentity: identity } : {}),
      files: [{ ...update, voxcueSignature: raw.voxcueSignature }] };
  }
  private async directories() {
    // Only fixed children of the main-owned userData directory are writable.
    for (const directory of [
      path.dirname(this.cacheDirectory),
      this.cacheDirectory,
      this.directory,
    ]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const stat = await lstat(directory);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        (await realpath(directory)) !==
          path.join(await realpath(path.dirname(directory)), path.basename(directory))
      )
        throw Error('Unsafe Mac update cache directory');
    }
  }
  private file(info: PlatformUpdateInfo, slot?: string) {
    return localArchivePath(this.directory, info.selectedRelease.binary.name, slot);
  }
  private completedSlot(name: string, sha512: string) {
    const cached: LocalUpdateInfo | undefined = this.cache.completed();
    if (cached?.path === name && cached.sha512 === sha512) return cached.archiveSlot;
  }
  private async registered(info: PlatformUpdateInfo, stat: Stats, file: string) {
    const completed: LocalUpdateInfo | undefined = this.cache.completed();
    const matching = completed?.path === info.path && completed.sha512 === info.sha512;
    // Old completed journals have no identity. They retain signed, read-only reuse.
    if (matching && !completed.archiveIdentity) return true;
    const slot = matching ? completed.archiveSlot : undefined;
    if (file !== this.file(info, slot) || !await this.ownership.owns(info, stat, slot)) return false;
    return !matching || completed.archiveIdentity === partialIdentity(await lstat(file, { bigint: true }));
  }
  private authenticated(info: PlatformUpdateInfo) {
    const update = signedMacUpdate(info, info.selectedRelease, this.publicKey);
    const minimum = update.minimumSystemVersion.split('.').map(Number);
    const system = process.getSystemVersion().split('.').map(Number);
    if (
      minimum.some(
        (part, index) =>
          part > (system[index] ?? 0) && minimum.slice(0, index).every((p, i) => p === (system[i] ?? 0)),
      )
    )
      throw Error('Update requires a newer macOS');
    return update;
  }
  private async complete(info: PlatformUpdateInfo, signal?: AbortSignal, verified?: VerifiedArchive,
    location?: { slot?: string; identity: string }): Promise<VerifiedArchive | undefined> {
    signal?.throwIfAborted();
    await this.directories();
    const update = this.authenticated(info);
    // A withdrawn release may expose an earlier download in an exclusive slot.
    // An ownership receipt can locate it only after the feed confirms the offer.
    const completed: LocalUpdateInfo | undefined = location ? undefined : this.cache.completed();
    const historical = completed && (completed.path !== info.path || completed.sha512 !== info.sha512);
    let slot = location?.slot ?? completed?.archiveSlot;
    if (historical) {
      const offer = this.cache.info();
      if (!offer || !sameUpdatePackage(offer, info)) return;
      slot = await this.ownership.slot(info.path, info.sha512);
    }
    const file = this.file(info, slot);
    try {
      const stat = verified && verified.file === file && verified.info.path === update.url &&
          verified.info.sha512 === update.sha512 && verified.stat.size === update.size &&
          sameArchiveVersion(verified.stat, await lstat(file))
        ? verified.stat : await verifyDownload(file, update, signal);
      if (location) {
        if (location.identity !== partialIdentity(await lstat(file, { bigint: true }))) return;
      } else if (historical) {
        if (!await this.ownership.owns(info, stat, slot)) return;
        const archiveIdentity = partialIdentity(await lstat(file, { bigint: true }));
        if (!archiveIdentity || !sameArchiveVersion(stat, await lstat(file))) return;
        signal?.throwIfAborted();
        const restored: LocalUpdateInfo = { ...info, archiveSlot: slot, archiveIdentity };
        await this.cache.completeDownload(restored);
      } else if (!await this.registered(info, stat, file)) return;
      return { info, file, slot, stat };
    } catch (error) {
      if (absent(error) || unsafeArchive(error)) return;
      if (error instanceof CorruptArchive) {
        // Unknown originals keep their path. The next transfer gets an exclusive slot.
        await this.ownership.discardCorrupt(info, error.observed, slot, signal);
        return;
      }
      throw error;
    }
  }
  private async removePartial(info: PlatformUpdateInfo) {
    await this.directories();
    const record = this.cache.partialIdentity();
    if (!record) return;
    const final = this.file(info, record.slot);
    const file = final + '.partial';
    const stat = await lstat(file, { bigint: true }).catch((error: unknown) => {
      if (absent(error)) return undefined;
      throw error;
    });
    if (!stat || partialIdentity(stat) !== record.identity) return;
    if (!stat.isFile() || stat.nlink > 2n || stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o077n)
      throw Error('Unsafe partial Mac update');
    if (stat.nlink === 2n) {
      const published = await lstat(final, { bigint: true });
      if (partialIdentity(published) !== record.identity) throw Error('Unsafe linked partial Mac update');
    }
    await unlink(file);
  }
  private async finishDownload(archive: VerifiedArchive) {
    const record = this.cache.partialIdentity();
    if (!record) throw Error('Missing Mac update publication journal');
    if (record.slot !== archive.slot || partialIdentity(await lstat(archive.file, { bigint: true })) !== record.identity)
      throw Error('Published Mac update was replaced');
    await this.ownership.record(archive.info, archive.stat, record.slot);
    if (!await this.ownership.owns(archive.info, await lstat(archive.file), record.slot))
      throw Error('Mac update ownership was not persisted');
    const complete: LocalUpdateInfo = { ...archive.info, archiveSlot: archive.slot, archiveIdentity: record.identity };
    await this.cache.completeDownload(complete);
  }
  private async clearIncomplete(cooldown: boolean) {
    if (cooldown) await this.cache.deferAutomaticDownload();
    await this.cache.clearJournal();
  }
  private recover() {
    this.recovering ??= (async () => {
      await this.directories();
      const journal = this.cache.journal();
      if (journal) {
        // A journal created before the exclusive file has no claim on a same-name ZIP.
        const record = this.cache.partialIdentity();
        if (!record) return this.clearIncomplete(true);
        // A crash after atomic publication must preserve its completed archive.
        await this.removePartial(journal);
        const archive = await this.complete(journal, this.lifetime.signal, undefined, record);
        if (archive) {
          await this.finishDownload(archive);
          this.checkedArchive = archive;
        } else await this.clearIncomplete(true);
      }
    })().finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }
  private readonly fetchRelease: ReleaseFetch = (input, init) =>
    net.fetch(input instanceof URL ? input.href : input, init);
  private readonly authenticateRelease = ({ candidate, metadata }: PlatformRelease) =>
    this.normalizeAuthenticatedInfo(platformUpdateInfo(candidate, metadata), metadata);
  private readonly lookup = async (signal: AbortSignal) => {
    const info = await fetchPlatformUpdate('macos-arm64', signal, this.fetchRelease, this.authenticateRelease);
    // Reject incompatible releases before publishing or clearing a pending install check.
    this.authenticated(info);
    return info;
  };
  async refreshDownloadedUpdate(signal: AbortSignal) {
    if (!this.archive || !this.selected) return;
    const active = AbortSignal.any([this.lifetime.signal, signal]);
    return this.cache.refreshDownloaded(this.selected, active, this.lookup);
  }
  async recheckInstall(signal: AbortSignal) {
    if (!this.archive || !this.selected) throw Error('No downloaded update');
    const active = AbortSignal.any([this.lifetime.signal, signal]);
    const replacement = await this.cache.recheckInstall(this.selected, active, () =>
      fetchInstallUpdate('macos-arm64', active, this.fetchRelease, release => {
        const info = this.authenticateRelease(release);
        this.authenticated(info);
        return info;
      }));
    // A bad local ZIP must not interrupt a chat or prompt to discard edits.
    if (!replacement) await this.verifyInstallArchive(active);
    return replacement;
  }
  checkForUpdates(force = false) {
    if (this.checking) return this.checking;
    this.checkSource = 'unknown';
    this.checking = (async () => {
      this.lifetime.signal.throwIfAborted();
      this.selected = undefined;
      this.update = undefined;
      this.archive = undefined;
      this.checkedArchive = undefined;
      await this.recover();
      await this.ownership.collect(app.getVersion(), (file, info) =>
        this.archive === file || this.feed !== undefined || this.installing ||
        this.selected?.path === info.path || this.cache.journal()?.path === info.path,
      this.lifetime.signal).catch(() => {});
      this.lifetime.signal.throwIfAborted();
      const completed = this.cache.completed();
      const latest = this.cache.info();
      let localInfo: PlatformUpdateInfo | undefined;
      // A successful check supersedes the old offer, including a withdrawal.
      // Retain its ZIP and ownership metadata for possible differential use.
      if (!force && completed && (!latest || sameUpdatePackage(latest, completed)) &&
          compareVersions(completed.version, app.getVersion()) > 0) {
        const archive = await this.complete(completed, this.lifetime.signal, this.checkedArchive);
        if (archive) {
          this.checkedArchive = archive;
          localInfo = completed;
        }
      }
      const info =
        localInfo ??
        (await this.cache.latest(force, async () => {
          this.checkSource = 'network';
          return this.lookup(this.lifetime.signal);
        }));
      if (this.checkSource === 'unknown') this.checkSource = 'cache';
      const update = this.authenticated(info);
      this.lifetime.signal.throwIfAborted();
      this.selected = info;
      this.update = update;
      this.emit(
        compareVersions(update.version, app.getVersion()) > 0
          ? 'update-available'
          : 'update-not-available',
        { version: update.version },
      );
      return {
        cancellationToken: {
          cancel: () => {
            void this.dispose().catch(() => {});
          },
        },
      };
    })().finally(() => {
      this.checking = undefined;
    });
    return this.checking;
  }
  lastCheckedAt() {
    return this.cache.lastCheckedAt();
  }
  lastCheckSource() { return this.checkSource; }
  isAutomaticDownloadAllowed() {
    return !this.disposed && this.cache.automaticAllowed();
  }
  restoreDownloadedUpdate(signal?: AbortSignal) {
    if (this.restoring) return this.restoring;
    const combined = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    this.restoring = (async () => {
      await this.recover();
      combined.throwIfAborted();
      const info = this.selected;
      const checked = this.checkedArchive;
      this.checkedArchive = undefined;
      if (!info || compareVersions(info.version, app.getVersion()) <= 0) return false;
      const archive = await this.complete(info, combined, checked);
      if (!archive) return false;
      combined.throwIfAborted();
      this.archive = archive.file;
      this.update = this.authenticated(info);
      return true;
    })().finally(() => {
      this.restoring = undefined;
    });
    return this.restoring;
  }
  downloadUpdate(signal?: AbortSignal, reportMethod?: (method: UpdateDownloadMethod) => void) {
    if (this.downloading) return this.downloading;
    const downloadSignal = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    this.downloading = (async () => {
      await this.recover();
      downloadSignal.throwIfAborted();
      const info = this.selected;
      const update = this.update;
      if (!info || !update || compareVersions(update.version, app.getVersion()) <= 0)
        throw Error('No newer verified update');
      const cached = await this.complete(info, downloadSignal);
      if (cached) {
        reportMethod?.('cached');
        downloadSignal.throwIfAborted();
        this.archive = cached.file;
        this.emit('update-downloaded');
        return;
      }
      this.archive = undefined;
      let slot = this.completedSlot(info.path, info.sha512);
      const preferred = this.file(info, slot);
      if (await exists(preferred) || await exists(preferred + '.partial')) slot = randomBytes(16).toString('hex');
      const file = this.file(info, slot);
      const partial = file + '.partial';
      await this.cache.beginDownload(info);
      const created = async (output: FileHandle) => {
        const initial = await output.stat({ bigint: true });
        const identity = partialIdentity(initial);
        if (!identity) throw Error('Cannot identify partial Mac update');
        try {
          await this.cache.recordPartial(identity, slot);
        } catch (error) {
          // No durable receipt. Only retire the unchanged, still-open empty file.
          const current = await lstat(partial, { bigint: true });
          if (current.nlink === 1n && !current.size && current.ctimeNs === initial.ctimeNs &&
              current.uid === BigInt(process.getuid!()) && !(current.mode & 0o077n) &&
              partialIdentity(current) === identity) await unlink(partial);
          throw error;
        }
      };
      let progressStep: number | undefined;
      let published = false;
      try {
        const fetcher = this.fetchRelease;
        const progress = (percent: number) => {
          const step = Math.floor(percent);
          if (!this.disposed && !downloadSignal.aborted && step !== progressStep) {
            progressStep = step;
            this.emit('download-progress', { percent });
          }
        };
        // A VPN or route can change between the cached offer and the actual download.
        const preferredSource = await resolveDownloadSource(fetcher, downloadSignal);
        const { tag, binary } = info.selectedRelease;
        const source = await selectDownloadSource(preferredSource, { tag, ...binary }, fetcher, downloadSignal);
        downloadSignal.throwIfAborted();
        const candidate = { ...info.selectedRelease, source };
        let verified: Stats | undefined;
        let attemptedDelta = false;
        const currentVersion = app.getVersion();
        const delta = [update.delta, update.olderDelta].find(plan => plan?.base.version === currentVersion);
        if (delta) {
          try {
            const baseName = `VoxCue-${delta.base.version}-arm64.zip`;
            const baseSlot = this.completedSlot(baseName, delta.base.sha512) ??
              await this.ownership.slot(baseName, delta.base.sha512);
            const baseline = localArchivePath(this.directory, baseName, baseSlot);
            verified = await downloadDifferential(candidate, update, delta,
              baseline, partial, downloadSignal, fetcher, progress, () => {
                attemptedDelta = true;
                reportMethod?.('delta');
              }, created);
          } catch (error) {
            downloadSignal.throwIfAborted();
            const code = (error as NodeJS.ErrnoException).code;
            // An unreadable baseline can use the full ZIP. A local write/permission
            // failure cannot be repaired by downloading an even larger file.
            if (code && code !== 'ENOENT' && !(error instanceof TransferError)) throw error;
            await this.removePartial(info);
            if (progressStep !== undefined) progress(0);
          }
        }
        if (!verified) {
          reportMethod?.(attemptedDelta ? 'full_fallback' : 'full');
          const transfer = new DownloadTransfer(candidate, fetcher, downloadSignal);
          try {
            verified = await downloadArchive(transfer, partial, update, downloadSignal, progress, created);
          } catch (error) {
            downloadSignal.throwIfAborted();
            // A server ignoring Range cannot be appended. A digest failure invalidates
            // every byte, including any prefix received from the other source.
            const retry = error instanceof CorruptArchive ? transfer.checksumRetry :
              error instanceof TransferError && error.restartFull ? transfer.source : undefined;
            if (!retry) throw error;
            await this.removePartial(info);
            downloadSignal.throwIfAborted();
            progressStep = undefined;
            progress(0);
            verified = await downloadArchive(
              new DownloadTransfer({ ...candidate, source: retry }, fetcher, downloadSignal),
              partial, update, downloadSignal, progress, created, false,
            );
          }
        }
        downloadSignal.throwIfAborted();
        // Publish without replacing an unrelated file that arrived during the download.
        const identity = this.cache.partialIdentity()?.identity;
        if (!identity || identity !== partialIdentity(await lstat(partial, { bigint: true })) ||
            !sameArchiveVersion(verified, await lstat(partial))) throw Error('Partial Mac update was replaced');
        await link(partial, file);
        published = true;
        await this.removePartial(info);
        await this.finishDownload({ info, file, slot, stat: verified });
        downloadSignal.throwIfAborted();
        this.archive = file;
        this.emit('update-downloaded');
      } catch (error) {
        // Recovery owns the journal after link. Never clear or complete it on a failed handoff.
        if (published) throw error;
        if ((error as NodeJS.ErrnoException).code === 'EEXIST' &&
            (error as NodeJS.ErrnoException).syscall === 'open') {
          await this.cache.clearJournal();
          throw error;
        }
        await this.removePartial(info);
        await this.clearIncomplete(this.disposed || downloadSignal.aborted || (error as Error)?.name === 'TimeoutError');
        downloadSignal.throwIfAborted();
        throw error;
      }
    })().finally(() => {
      this.downloading = undefined;
    });
    return this.downloading;
  }
  private failInstall(message: string) {
    this.installing = false;
    this.committed = false;
    this.feed?.close();
    this.feed = undefined;
    if (!this.disposed) this.emit('error', new Error(message));
  }
  readonly reportsInstallHandoff = true;
  quitAndInstall(_silent?: boolean, _forceRunAfter?: boolean, handedOff?: () => void, beforeHandoff?: () => void) {
    if (this.disposed || this.installing || !this.archive || !this.update)
      throw Error('No verified downloaded update');
    this.installing = true;
    const installation = this.install(handedOff, beforeHandoff).catch((error) => {
      this.failInstall('Mac update installation failed');
      throw error;
    });
    // The caller receives setup failure; dispose still waits for its cleanup
    // without reporting the same already-handled installation error twice.
    this.installation = installation.catch(() => {});
    return installation;
  }
  private async verifyInstallArchive(signal: AbortSignal) {
    signal.throwIfAborted();
    const info = this.selected!;
    const file = this.archive!;
    const update = this.authenticated(info);
    await this.directories();
    try {
      const verified = await verifyDownload(file, update, signal);
      if (!await this.registered(info, verified, file))
        throw new UnsafeArchive('Mac update ownership changed before installation');
      signal.throwIfAborted();
      return { file, update, verified };
    } catch (error) {
      signal.throwIfAborted();
      if (absent(error) || unsafeArchive(error) || error instanceof CorruptArchive) {
        this.archive = undefined;
        this.emit('download-invalidated');
      }
      throw error;
    }
  }
  private async install(handedOff?: () => void, beforeHandoff?: () => void) {
    // The file may have changed while the user was confirming and saving.
    const { file, update, verified } = await this.verifyInstallArchive(this.lifetime.signal);
    const feed = await installFeed(file, update, verified);
    this.feed = feed;
    this.lifetime.signal.throwIfAborted();
    beforeHandoff?.();
    let quitRequested = false;
    this.native.begin(feed.url, (event) => {
      if (this.feed !== feed || this.disposed || quitRequested) return;
      if (event.type === 'ready' && !this.committed) {
        try {
          beforeHandoff?.();
          this.native.commit();
        } catch {
          this.native.cancel();
          this.failInstall('Mac update commit failed');
          return;
        }
        this.committed = true;
        handedOff?.();
      } else if (event.type === 'quit' && this.committed) {
        quitRequested = true;
        app.quit();
      } else if (event.type === 'error') {
        this.failInstall('Mac update installation failed');
      }
    });
  }
  dispose() {
    if (this.disposing) return this.disposing;
    this.disposed = true;
    this.lifetime.abort();
    if (!this.committed) this.native.cancel();
    this.disposing = (async () => {
      const jobs = [this.checking, this.downloading, this.restoring, this.installation].filter(
        Boolean,
      ) as Promise<unknown>[];
      const results = await Promise.allSettled(jobs);
      this.feed?.close();
      this.feed = undefined;
      for (const result of results)
        if (result.status === 'rejected' && result.reason?.name !== 'AbortError')
          throw result.reason;
    })();
    return this.disposing;
  }
}

export function createMacUpdateDriver(): UpdateDriver {
  if (!app.isPackaged || process.platform !== 'darwin' || process.arch !== 'arm64')
    throw Error('Unsupported Mac update host');
  const config = JSON.parse(
    readFileSync(path.join(process.resourcesPath, 'voxcue-update.json'), 'utf8'),
  );
  if (config.protocol !== 1 || config.repository !== releaseRepository)
    throw Error('Invalid Mac update configuration');
  publicUpdateKey(config.publicKey);
  const native = require(
    path.join(process.resourcesPath, 'native/VoxCue.Updater.node'),
  ) as NativeInstaller;
  return new MacUpdateDriver(
    config.publicKey,
    native,
    path.join(app.getPath('userData'), 'updates'),
  );
}
