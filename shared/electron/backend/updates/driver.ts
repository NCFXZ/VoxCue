import { selectDownloadSource, TransferError } from '../transfer';
import { createReadStream, existsSync, lstatSync, type BigIntStats } from 'node:fs';
import { lstat, open, readFile, realpath, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { storeUpdateMessage } from '../../contracts/updates';
import type { UpdateDriver } from './service';
import type { UpdateCheckSource, UpdateDownloadMethod } from '../../contracts/telemetryOperations';
import { alternateReleaseChannel, resolveDownloadSource, type DownloadSource } from '../downloads';
import { compareVersions, releaseAssetUrl, releaseTarget } from './releases';
import { writeWindowsInstaller } from './windowsTransfer';
import type { AppUpdater } from 'electron-updater';
import type { DownloadOptions } from 'builder-util-runtime';
import type { DownloadExecutorTask, DownloadExecutorResult } from 'electron-updater/out/AppUpdater';
import type { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper';
import { fetchInstallUpdate, fetchPlatformUpdate, platformReleaseProvider, updateNetworkFailure, type PlatformRelease, type ReleaseFetch } from './provider';
import {
  UpdateCache,
  platformUpdateInfo,
  validatePlatformUpdate,
  type PlatformUpdateInfo,
} from './cache';

interface DriverOptions {
  cacheDirectory?: string;
  mapInfo?: typeof platformUpdateInfo;
  validate?: typeof validatePlatformUpdate;
  installEvents?: Pick<EventEmitter, 'once' | 'removeListener'>;
}
// Pinned electron-updater internals are confined to this adapter. Installation
// still runs through its stock downloader, signature verifier and NSIS state.
interface StockCacheAccess {
  readonly installerPath: string | null;
  differentialDownloadInstaller?: (...args: any[]) => Promise<boolean>;
  executeDownload(options: DownloadExecutorTask): Promise<DownloadExecutorResult>;
  getOrCreateDownloadHelper(): Promise<{
    cacheDir: string;
    cacheDirForPendingUpdate: string;
    cleanCacheDirForPendingUpdate(): Promise<void>;
    validateDownloadedPath: DownloadedUpdateHelper['validateDownloadedPath'];
  }>;
  verifySignature(file: string): Promise<string | null>;
  httpExecutor: {
    download(url: URL, destination: string, options: DownloadOptions): Promise<string>;
    downloadToBuffer: (...args: any[]) => Promise<any>;
  };
}
interface VerifiedInstaller {
  file: string;
  identity: string;
  fileId: string | undefined;
}
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const partialIdentity = (stat: BigIntStats) =>
  stat.isFile() && stat.ino > 0n && stat.birthtimeNs > 0n
    ? [stat.dev, stat.ino, stat.birthtimeNs].join('/')
    : undefined;
const installerIdentity = (file: string, info: PlatformUpdateInfo, stat: BigIntStats) =>
  [file, info.sha512, stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs].join('\0');
const stockName = (binary: string, slot?: string) => slot ? `voxcue-${slot}-${binary}` : binary;
function matchesStockName(name: unknown, binary: string): name is string {
  if (name === binary) return true;
  if (typeof name !== 'string') return false;
  const slot = /^voxcue-([a-f0-9]{32})-/.exec(name)?.[1];
  return !!slot && name === stockName(binary, slot);
}

export function configurePlatformUpdates(
  updater: AppUpdater,
  target: NonNullable<ReturnType<typeof releaseTarget>>,
  fetcher: ReleaseFetch = (input, init) =>
    updater.netSession.fetch(input instanceof URL ? input.href : input, init),
  options: DriverOptions = {},
): UpdateDriver {
  const lifetime = new AbortController();
  const cacheEvents = new EventEmitter();
  const native = updater as unknown as StockCacheAccess;
  const validate = options.validate ?? validatePlatformUpdate;
  const mapInfo = options.mapInfo ?? platformUpdateInfo;
  const cache = options.cacheDirectory
    ? new UpdateCache(options.cacheDirectory, target, validate)
    : undefined;
  const guardedWindows = target === 'windows-x64' && !!cache;
  let selected: PlatformUpdateInfo | undefined;
  let localComplete: PlatformUpdateInfo | undefined;
  let checkedInstaller: VerifiedInstaller | false = false;
  let downloadedIdentity: string | undefined;
  let checkedAt: number | null = null;
  let checkSource: UpdateCheckSource = 'unknown';
  let forceNext = false;
  let disposed = false;
  let checking: ReturnType<AppUpdater['checkForUpdates']> | undefined;
  let downloading: Promise<unknown> | undefined;
  let restoring: Promise<boolean> | undefined;
  let recovering: Promise<void> | undefined;
  let installation: Promise<void> | undefined;
  let disposing: Promise<void> | undefined;
  let transferSource: DownloadSource | undefined;
  const redirectNativeError = (...args: unknown[]) => {
    if (!downloading && cacheEvents.listenerCount('error')) cacheEvents.emit('error', ...args);
  };
  const authenticate = ({ candidate, metadata }: PlatformRelease) => validate(mapInfo(candidate, metadata), target);
  const lookup = (signal: AbortSignal) => fetchPlatformUpdate(target, signal, fetcher, authenticate);
  updater.setFeedURL({
    provider: 'custom',
    updateProvider: platformReleaseProvider(target, lifetime.signal, fetcher, async () => {
      const remote = async () => {
        checkSource = 'network';
        const info = await lookup(lifetime.signal);
        checkedAt = Date.now();
        return info;
      };
      lifetime.signal.throwIfAborted();
      selected = localComplete ?? (cache ? await cache.latest(forceNext, remote) : await remote());
      if (checkSource === 'unknown') checkSource = 'cache';
      lifetime.signal.throwIfAborted();
      return selected;
    }, () => transferSource),
  });
  updater.logger = null;
  if (target === 'windows-x64') updater.on('error', redirectNativeError);

  async function pendingDirectory() {
    const helper = await native.getOrCreateDownloadHelper();
    const root = path.resolve(helper.cacheDir);
    const pending = path.resolve(helper.cacheDirForPendingUpdate);
    if (path.dirname(pending) !== root || path.basename(pending) !== 'pending')
      throw Error('Invalid native update cache directory');
    try {
      const parent = await lstat(root);
      if (!parent.isDirectory() || parent.isSymbolicLink())
        throw Error('Unsafe native update cache directory');
      const directory = await lstat(pending);
      if (
        !directory.isDirectory() ||
        directory.isSymbolicLink() ||
        (await realpath(pending)) !== path.join(await realpath(root), 'pending')
      )
        throw Error('Unsafe native update cache directory');
    } catch (error) {
      if (!absent(error)) throw error;
    }
    return pending;
  }
  async function cachedInfo(pending: string) {
    try {
      const file = path.join(pending, 'update-info.json');
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096)
        throw Error('Unsafe native update cache metadata');
      const metadata = JSON.parse(await readFile(file, 'utf8')) as { fileName?: unknown; sha512?: unknown } | null;
      if (metadata && typeof metadata.fileName === 'string' &&
          (!/^[\w.-]+$/.test(metadata.fileName) || metadata.fileName === '.' || metadata.fileName === '..'))
        throw Error('Unsafe native update cache filename');
      return metadata;
    } catch (error) {
      if (absent(error) || error instanceof SyntaxError) return null;
      throw error;
    }
  }
  async function complete(
    info: PlatformUpdateInfo,
    signal?: AbortSignal,
    verifySignature = false,
    checked?: VerifiedInstaller | false,
  ) {
    info = validate(info, target);
    signal?.throwIfAborted();
    const pending = await pendingDirectory();
    const metadata = await cachedInfo(pending);
    if (!metadata || !matchesStockName(metadata.fileName, info.selectedRelease.binary.name) ||
        metadata.sha512 !== info.sha512)
      return false;
    return verifyInstallerFile(path.join(pending, metadata.fileName), info, signal, verifySignature, checked);
  }
  async function verifyInstallerFile(
    file: string, info: PlatformUpdateInfo, signal?: AbortSignal, verifySignature = false,
    checked?: VerifiedInstaller | false,
  ) {
    let stat;
    try {
      stat = await lstat(file, { bigint: true });
    } catch (error) {
      if (absent(error)) return false;
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('Unsafe cached update file');
    if (stat.size !== BigInt(info.selectedRelease.binary.size)) return false;
    const observed = installerIdentity(file, info, stat);
    if (checked && checked.identity === observed && stat.ino > 0n && stat.ctimeNs > 0n) {
      signal?.throwIfAborted();
      return checked;
    }
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
    signal?.throwIfAborted();
    if (hash.digest('base64') !== info.sha512) return false;
    if (verifySignature && (await native.verifySignature(file)) !== null)
      throw Error('Cached update signature verification failed');
    if (verifySignature) {
      const after = await lstat(file, { bigint: true }).catch(error => {
        if (!absent(error)) throw error;
      });
      if (!after?.isFile() || installerIdentity(file, info, after) !== observed) throw Error('Offline update cache changed');
    }
    signal?.throwIfAborted();
    return { file, identity: observed, fileId: partialIdentity(stat) };
  }
  async function verifyInstall(signal: AbortSignal) {
    signal.throwIfAborted();
    try {
      const info = selected ?? cache?.info();
      // Always repeat the digest and signer checks. Even an identical copy
      // must not replace the file bound to the current restart action.
      const verified = info && await complete(info, signal, true);
      if (!verified || (target === 'windows-x64' && (
          (guardedWindows && verified.identity !== downloadedIdentity) ||
          native.installerPath !== verified.file ||
          installerIdentity(verified.file, info!, lstatSync(verified.file, { bigint: true })) !== verified.identity)))
        throw Error('Authenticated update is unavailable or changed before installation');
    } catch (error) {
      signal.throwIfAborted();
      if (target === 'windows-x64') cacheEvents.emit('download-invalidated');
      throw error;
    }
  }
  async function collectInstalledFiles() {
    if (!cache || target !== 'windows-x64') return;
    const items = [...cache.ownedInstallers()];
    await cache.collectArchived(lifetime.signal, async rows => retireInstallers(rows, await pendingDirectory()));
    const prior = cache.info();
    // Earlier signed downloads used the exact public name in pending. Only
    // migrate that stock slot when both the signed journal and Builder agree.
    const legacy = prior && options.validate && 'voxcueSignature' in prior &&
      compareVersions(prior.version, updater.currentVersion.version) <= 0 &&
      !items.some(item => item.info.path === prior.path && !item.slot) ? prior : undefined;
    if (!items.length && !legacy) return;
    const pending = await pendingDirectory();
    if (legacy) {
      try {
        const metadata = await cachedInfo(pending);
        if (metadata?.fileName === legacy.path && metadata.sha512 === legacy.sha512) {
          const file = path.join(pending, legacy.path);
          const stat = await lstat(file, { bigint: true });
          const marker = await lstat(path.join(pending, 'update-info.json'), { bigint: true });
          const identity = partialIdentity(stat);
          if (identity && stat.nlink === 1n && marker.isFile() && marker.nlink === 1n &&
              stat.ctimeNs <= marker.mtimeNs && file !== native.installerPath)
            items.push({ info: legacy, identity });
        }
      } catch { /* Missing or replaced legacy evidence cannot authorize removal. */ }
    }
    await cache.forgetInstallers(await retireInstallers(items, pending, legacy));
  }
  async function retireInstallers(items: ReturnType<UpdateCache['ownedInstallers']>, pending: string, legacy?: PlatformUpdateInfo) {
    const retired = new Set<string>();
    for (const item of items) {
      lifetime.signal.throwIfAborted();
      if (compareVersions(item.info.version, updater.currentVersion.version) > 0) continue;
      const file = path.join(pending, stockName(item.info.selectedRelease.binary.name, item.slot));
      if (file === native.installerPath) continue;
      let recorded = item.info !== legacy;
      try {
        const before = await lstat(file, { bigint: true });
        if (partialIdentity(before) === item.identity) {
          if (before.nlink !== 1n) continue;
          const stock = !item.slot && 'voxcueSignature' in item.info;
          const verified = await verifyInstallerFile(file, item.info, lifetime.signal, stock);
          if (verified) {
            // The next remote offer can replace both legacy proofs while unlink is busy.
            if (!recorded) {
              if (!cache || verified.fileId !== item.identity) continue;
              await cache.rememberLegacyInstaller(item.info, item.identity);
              recorded = true;
            }
            const after = await lstat(file, { bigint: true });
            lifetime.signal.throwIfAborted();
            if (file === native.installerPath || after.nlink !== 1n) continue;
            if (partialIdentity(after) === item.identity &&
                installerIdentity(file, item.info, after) === verified.identity) await unlink(file);
          }
        }
        if (recorded) retired.add(item.identity);
      } catch (error) {
        if (recorded && absent(error)) retired.add(item.identity);
        // Keep the record on sharing violations or I/O failure for the next check.
      }
    }
    return retired;
  }
  async function removePartial(info: PlatformUpdateInfo) {
    const pending = await pendingDirectory();
    const { identity, slot } = cache?.partialIdentity() ?? {};
    if (!identity) return;
    const file = path.join(pending, 'temp-' + stockName(info.selectedRelease.binary.name, slot));
    try {
      const stat = await lstat(file, { bigint: true });
      if (stat.isDirectory()) throw Error('Unsafe partial update file');
      if (partialIdentity(stat) === identity) await unlink(file);
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }

  async function guardedDownload(
    info: PlatformUpdateInfo,
    signal: AbortSignal,
    offline: VerifiedInstaller | false,
    reportMethod?: (method: UpdateDownloadMethod) => void,
    retryWith?: (source: DownloadSource) => void,
  ) {
    const run = () => stockDownload(info, signal, Boolean(offline), reportMethod, retryWith);
    if (target !== 'windows-x64' || !cache) return run();
    const helper = await native.getOrCreateDownloadHelper();
    const pending = await pendingDirectory();
    const binary = info.selectedRelease.binary.name;
    const execute = native.executeDownload;
    const clean = helper.cleanCacheDirForPendingUpdate;
    let reused = offline;
    // Stock writes these working files even on certain cache hits. Never let
    // a link in an updater-owned slot redirect a write to someone else's file.
    for (const file of [path.join(helper.cacheDir, 'current.blockmap'),
      path.join(pending, 'current.blockmap'), path.join(pending, 'update-info.json')]) {
      try {
        const stat = await lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
          throw Error('Unsafe native update working file');
      } catch (error) {
        if (!absent(error)) throw error;
      }
    }
    // Stock clear() also resets its in-memory installer. Its emptyDir() would
    // discard unrelated installers, blockmaps and user files on any failure.
    helper.cleanCacheDirForPendingUpdate = async () => {};
    native.executeDownload = async function (options) {
      const verified = await complete(info, signal, true, offline);
      if (!verified && offline) throw Error('Offline update cache changed');
      // Stock renames and unlinks by path. A fresh transfer gets its own slot
      // even when the public filename is still free at the start of the request.
      const slot = verified ? undefined : randomUUID().replaceAll('-', '');
      const name = stockName(binary, slot);
      let fileInfo = options.fileInfo;
      if (slot) {
        // executeDownload consults this URL for its local filename only. The
        // NSIS task closes over the originally resolved remote URL and digest.
        const url = new URL(fileInfo.url.href);
        url.pathname = url.pathname.slice(0, url.pathname.lastIndexOf('/') + 1) + name;
        fileInfo = { ...fileInfo, url };
      }
      const validateDownloadedPath = helper.validateDownloadedPath;
      helper.validateDownloadedPath = async () => {
        if (!verified) return null;
        // Stock's same-process fast path checks existence only. Supply the
        // authenticated local path; stock done(false) restores its native state.
        const hit = await complete(info, signal, true, verified);
        if (!hit || hit.identity !== verified.identity) throw Error('Offline update cache changed');
        reused = hit;
        reportMethod?.('cached');
        return hit.file;
      };
      try {
        return await execute.call(this, {
          ...options,
          fileInfo,
          task: async (destination, ...args) => {
            if (offline) throw Error('Offline update cache changed');
            if (destination !== path.join(pending, 'temp-' + name))
              throw Error('Unexpected stock update destination');
            const handle = await open(destination, 'wx');
            try {
              const identity = partialIdentity(await handle.stat({ bigint: true }));
              if (!identity) throw Error('Cannot identify the partial update file');
              try {
                await cache.recordPartial(identity, slot);
              } catch (error) {
                // The durable journal cannot authorize a later cleanup. Retire
                // only the still-open empty file we just claimed exclusively.
                const current = await lstat(destination, { bigint: true });
                if (current.nlink === 1n && !current.size && partialIdentity(current) === identity)
                  await unlink(destination);
                throw error;
              }
            } finally {
              await handle.close();
            }
            return options.task(destination, ...args);
          },
        });
      } finally {
        helper.validateDownloadedPath = validateDownloadedPath;
      }
    };
    try {
      const result = await run();
      const final = await complete(info, signal, true, reused);
      if (!final || final.file !== native.installerPath ||
          (reused ? reused.identity !== final.identity : !final.fileId || final.fileId !== cache.partialIdentity()?.identity))
        throw Error('Authenticated update is unavailable or changed after downloading');
      downloadedIdentity = final.identity;
      return result;
    } finally {
      native.executeDownload = execute;
      helper.cleanCacheDirForPendingUpdate = clean;
    }
  }
  function recover() {
    recovering ??= (async () => {
      const journal = cache?.journal();
      if (!journal) return;
      if (await complete(journal)) await cache!.clearJournal(true);
      else await clearIncomplete(journal, true);
    })().finally(() => {
      recovering = undefined;
    });
    return recovering;
  }
  async function clearIncomplete(info: PlatformUpdateInfo, cooldown: boolean) {
    let failure: unknown;
    if (cooldown) {
      try {
        await cache!.deferAutomaticDownload();
      } catch (error) {
        failure = error;
      }
    }
    // Still remove an owned partial if persisting the cooldown fails. Keep the
    // durable journal on either failure so the next launch retries cleanup.
    try {
      await removePartial(info);
    } catch (error) {
      failure ??= error;
    }
    if (failure) throw failure;
    // Stock can rename the verified download just before crashing while it
    // writes update-info.json. Retain ownership of that exact final inode too.
    const partial = cache!.partialIdentity();
    let published = false;
    if (partial) {
      const final = path.join(await pendingDirectory(), stockName(info.selectedRelease.binary.name, partial.slot));
      try {
        published = partialIdentity(await lstat(final, { bigint: true })) === partial.identity;
      } catch (error) {
        if (!absent(error)) throw error;
      }
    }
    await cache!.clearJournal(published);
  }
  function resetProgress(info: PlatformUpdateInfo) {
    updater.emit('download-progress', {
      percent: 0, total: info.selectedRelease.binary.size, transferred: 0, delta: 0, bytesPerSecond: 0,
    });
  }
  async function stockDownload(
    info: PlatformUpdateInfo,
    signal: AbortSignal,
    offline = false,
    reportMethod?: (method: UpdateDownloadMethod) => void,
    retryWith?: (source: DownloadSource) => void,
  ) {
    signal.throwIfAborted();
    const runtime = createRequire(require.resolve('electron-updater/package.json'))(
      'builder-util-runtime',
    ) as typeof import('builder-util-runtime');
    const { CancellationToken, CURRENT_APP_INSTALLER_FILE_NAME } = runtime;
    const cancellation = new CancellationToken();
    const abort = () => cancellation.cancel();
    signal.addEventListener('abort', abort, { once: true });
    const windowsTransfer = target === 'windows-x64' && !offline;
    const executor = offline || windowsTransfer ? native.httpExecutor : undefined;
    const download = executor?.download,
      buffer = executor?.downloadToBuffer;
    const differential = windowsTransfer && native.differentialDownloadInstaller;
    let attemptedDelta = false;
    if (offline && executor) {
      // Never fall through to network if a complete cache changes while restoring.
      executor.download = executor.downloadToBuffer = async () => {
        throw Error('Offline update cache changed');
      };
    } else if (executor && differential) {
      native.differentialDownloadInstaller = async function (...args) {
        // A rejected resume or digest needs one clean full transfer.
        if (cache && options.validate && !retryWith) return true;
        const helper = await native.getOrCreateDownloadHelper();
        const baseline = path.join(helper.cacheDir, CURRENT_APP_INSTALLER_FILE_NAME);
        try {
          const stat = await lstat(baseline);
          if (!stat.isFile() || stat.size === 0) return true;
          const handle = await open(baseline, 'r');
          await handle.close();
        } catch (error) {
          if (['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) return true;
          throw error;
        }
        signal.throwIfAborted();
        return differential.apply(this, args);
      };
      executor.downloadToBuffer = function (...args) {
        if (!attemptedDelta) reportMethod?.('delta');
        attemptedDelta = true;
        return buffer!.apply(this, args);
      };
    }
    if (executor && windowsTransfer) {
      executor.download = async function (url, destination, downloadOptions) {
        if (attemptedDelta) resetProgress(info);
        reportMethod?.(attemptedDelta ? 'full_fallback' : 'full');
        // Adapt only the signed, journaled full installer. NSIS still handles
        // its differential path, signature checks, atomic rename and install.
        if (cache && options.validate && transferSource) {
          const candidate = { ...info.selectedRelease, source: transferSource };
          const partial = cache.partialIdentity();
          if (!partial?.slot || url.href !== releaseAssetUrl(candidate, info.path).href ||
              downloadOptions.sha512 !== info.sha512 ||
              destination !== path.join(await pendingDirectory(), 'temp-' + stockName(info.path, partial.slot)) ||
              partialIdentity(await lstat(destination, { bigint: true })) !== partial.identity)
            throw Error('Unexpected Windows installer transfer');
          const file = await open(destination, 'r+');
          try {
            const stat = await file.stat({ bigint: true });
            if (stat.nlink !== 1n || partialIdentity(stat) !== partial.identity)
              throw Error('Windows installer partial changed');
            await writeWindowsInstaller(file, candidate, fetcher, signal, downloadOptions, runtime, retryWith);
            return destination;
          } finally {
            await file.close();
          }
        }
        try {
          return await download!.call(this, url, destination, downloadOptions);
        } catch (error) {
          const failure = error as NodeJS.ErrnoException | null;
          if (!signal.aborted && !failure?.path &&
              !['EACCES', 'EBUSY', 'EDQUOT', 'EIO', 'ENOSPC', 'EPERM', 'EROFS'].includes(failure?.code ?? ''))
            retryWith?.(alternateReleaseChannel(transferSource ?? 'github'));
          throw error;
        }
      };
    }
    try {
      const result = await updater.downloadUpdate(cancellation);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      if (executor) {
        executor.download = download!;
        executor.downloadToBuffer = buffer!;
      }
      if (differential) native.differentialDownloadInstaller = differential;
    }
  }
  return {
    get autoDownload() {
      return updater.autoDownload;
    },
    set autoDownload(value) {
      updater.autoDownload = value;
    },
    get autoInstallOnAppQuit() {
      return updater.autoInstallOnAppQuit;
    },
    set autoInstallOnAppQuit(value) {
      updater.autoInstallOnAppQuit = value;
    },
    get allowDowngrade() {
      return updater.allowDowngrade;
    },
    set allowDowngrade(value) {
      updater.allowDowngrade = value;
    },
    get allowPrerelease() {
      return updater.allowPrerelease;
    },
    set allowPrerelease(value) {
      updater.allowPrerelease = value;
    },
    on(event, listener) {
      if (event === 'download-invalidated' || (guardedWindows && event === 'update-downloaded') ||
          (target === 'windows-x64' && event === 'error')) cacheEvents.on(event, listener);
      else updater.on(event, listener);
    },
    removeListener(event, listener) {
      if (event === 'download-invalidated' || (guardedWindows && event === 'update-downloaded') ||
          (target === 'windows-x64' && event === 'error')) cacheEvents.removeListener(event, listener);
      else updater.removeListener(event, listener);
    },
    async refreshDownloadedUpdate(signal) {
      if (!cache || !selected) return;
      const active = AbortSignal.any([lifetime.signal, signal]);
      return cache.refreshDownloaded(selected, active, lookup);
    },
    async recheckInstall(signal) {
      if (!cache || !selected) throw Error('Missing downloaded update metadata');
      const active = AbortSignal.any([lifetime.signal, signal]);
      const replacement = await cache.recheckInstall(selected, active, () =>
        fetchInstallUpdate(target, active, fetcher, authenticate));
      if (!replacement) await verifyInstall(active);
      return replacement;
    },
    checkForUpdates(force = false) {
      if (checking) return checking;
      checkSource = 'unknown';
      checkedInstaller = false;
      checking = (async () => {
        lifetime.signal.throwIfAborted();
        await recover();
        // Best effort. The NSIS differential baseline lives outside pending.
        await collectInstalledFiles().catch(() => {});
        lifetime.signal.throwIfAborted();
        localComplete = undefined;
        const info = cache?.info();
        let proof: VerifiedInstaller | false = false;
        if (
          !force &&
          target === 'windows-x64' &&
          info &&
          compareVersions(info.version, updater.currentVersion.version) > 0
        ) {
          proof = await complete(info, lifetime.signal, true);
          if (proof) localComplete = info;
        }
        lifetime.signal.throwIfAborted();
        forceNext = force;
        const result = await updater.checkForUpdates();
        if (result && localComplete === selected) checkedInstaller = proof;
        return result;
      })().finally(() => {
        checking = undefined;
        forceNext = false;
        localComplete = undefined;
      });
      return checking;
    },
    downloadUpdate(signal, reportMethod) {
      if (downloading) return downloading;
      checkedInstaller = false;
      const combined = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
      downloading = (async () => {
        await recover();
        combined.throwIfAborted();
        const info = selected ?? cache?.info();
        if (cache && !info) throw Error('Check updates before downloading');
        const cached = guardedWindows && info ? await complete(info, combined, true) : false;
        // One durable intent covers egress lookup, probing and any full restart.
        if (cache && !cached) await cache.beginDownload(info!);
        try {
          if (target === 'windows-x64' && info && !cached) {
            const source = await resolveDownloadSource(fetcher, combined);
            const { tag, binary } = info.selectedRelease;
            transferSource = await selectDownloadSource(source, { tag, ...binary }, fetcher, combined);
          }
          combined.throwIfAborted();
          let retry: DownloadSource | undefined;
          let result: unknown;
          try {
            result = await guardedDownload(info!, combined, cached, reportMethod, next => { retry = next; });
          } catch (error) {
            if (!retry || target !== 'windows-x64' || !info) throw error;
            combined.throwIfAborted();
            if (cache) await removePartial(info);
            combined.throwIfAborted();
            resetProgress(info);
            transferSource = retry;
            result = await guardedDownload(info, combined, cached, reportMethod);
          }
          if (cache && !cached) await cache.clearJournal(true);
          combined.throwIfAborted();
          if (guardedWindows) cacheEvents.emit('update-downloaded', info);
          return result;
        } catch (error) {
          if (cache && !cached) {
            if (await complete(info!)) await cache.clearJournal(true);
            else {
              const failure = error instanceof TransferError ? error.cause ?? error : error;
              await clearIncomplete(info!, combined.aborted || updateNetworkFailure(failure) === 'timeout');
            }
          }
          combined.throwIfAborted();
          if (target === 'windows-x64' && cacheEvents.listenerCount('error'))
            cacheEvents.emit('error', error);
          throw error;
        } finally {
          transferSource = undefined;
        }
      })().finally(() => {
        downloading = undefined;
      });
      return downloading;
    },
    restoreDownloadedUpdate(signal) {
      if (restoring) return restoring;
      const checked = checkedInstaller;
      checkedInstaller = false;
      restoring = (async () => {
        const combined = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
        await recover();
        combined.throwIfAborted();
        const info = selected ?? cache?.info();
        if (target !== 'windows-x64' || !info) return false;
        const verified = await complete(info, combined, true, checked);
        if (!verified) return false;
        await guardedDownload(info, combined, verified);
        return true;
      })().finally(() => {
        restoring = undefined;
      });
      return restoring;
    },
    isAutomaticDownloadAllowed: () => !disposed && (cache?.automaticAllowed() ?? true),
    lastCheckedAt: () => (cache ? cache.lastCheckedAt() : checkedAt),
    lastCheckSource: () => checkSource,
    reportsInstallHandoff: !!options.installEvents,
    quitAndInstall(silent, forceRun, handedOff, beforeHandoff) {
      installation ??= (async () => {
        await verifyInstall(lifetime.signal);
        lifetime.signal.throwIfAborted();
        // NSIS can start the installer synchronously, before its quit event.
        beforeHandoff?.();
        const events = options.installEvents;
        if (!events) return updater.quitAndInstall(silent, forceRun);
        let accepted = false;
        const confirm = () => {
          if (lifetime.signal.aborted) return;
          accepted = true;
          handedOff?.();
        };
        events.once('before-quit-for-update', confirm);
        try {
          updater.quitAndInstall(silent, forceRun);
          // The pinned BaseUpdater queues this event with setImmediate only when
          // install() accepts. Record it in the listener, before Electron quits.
          await new Promise<void>(resolve => setImmediate(resolve));
          if (!accepted) {
            lifetime.signal.throwIfAborted();
            throw Error('The native updater did not accept the installation handoff');
          }
        } finally {
          events.removeListener('before-quit-for-update', confirm);
        }
      })().finally(() => {
        installation = undefined;
      });
      return installation;
    },
    dispose() {
      if (disposing) return disposing;
      disposed = true;
      lifetime.abort();
      disposing = (async () => {
        const jobs = [checking, downloading, restoring, installation].filter(
          Boolean,
        ) as Promise<unknown>[];
        const results = await Promise.allSettled(jobs);
        await recover();
        for (const result of results)
          if (result.status === 'rejected' && result.reason?.name !== 'AbortError')
            throw result.reason;
      })().finally(() => {
        if (target === 'windows-x64') updater.removeListener('error', redirectNativeError);
      });
      return disposing;
    },
  };
}

export function createUpdateDriver(
  packaged: boolean,
  options: DriverOptions = {},
): UpdateDriver | undefined {
  const target = releaseTarget(process.platform, process.arch);
  if (
    !packaged ||
    process.windowsStore ||
    !target ||
    !existsSync(path.join(process.resourcesPath, 'app-update.yml'))
  )
    return undefined;
  // app-update.yml retains its original stock cache and signature settings.
  const { autoUpdater } = require('electron-updater') as typeof import('electron-updater');
  return configurePlatformUpdates(autoUpdater, target, undefined, options);
}

export function updateUnavailableReason(packaged: boolean) {
  if (!packaged) return '开发版本不检查线上更新，请使用 VoxCue 安装版。';
  if (process.windowsStore) return storeUpdateMessage;
  if (!releaseTarget(process.platform, process.arch))
    return '当前系统或处理器架构不支持自动更新；macOS 仅支持 Apple Silicon。';
  return '便携版不支持自动安装更新，请使用 VoxCue 安装版。';
}
