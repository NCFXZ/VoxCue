import type { UpdateState } from '../../contracts/updates';
import { compareVersions } from '../../contracts/versions';
import { updateInterval } from './cache';
import { updateTargetVersion, type CaptureOperations, type UpdateCheckSource, type UpdateDownloadMethod } from '../../contracts/telemetryOperations';

// Only the native adapter owns electron-updater, release URLs and downloaded paths.
type UpdateDriverEvent =
  'update-available' | 'update-not-available' | 'download-progress' | 'update-downloaded' | 'download-invalidated' | 'error';
export interface UpdateDriver {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
  on(event: UpdateDriverEvent, listener: (...args: any[]) => void): unknown;
  removeListener(event: UpdateDriverEvent, listener: (...args: any[]) => void): unknown;
  checkForUpdates(force?: boolean): Promise<{ cancellationToken?: { cancel(): void } } | null>;
  restoreDownloadedUpdate?(signal?: AbortSignal): Promise<boolean>;
  refreshDownloadedUpdate?(signal: AbortSignal): Promise<string | undefined>;
  /** A version (including the same version with different bytes) replaces the offer. */
  recheckInstall(signal: AbortSignal): Promise<string | undefined>;
  isAutomaticDownloadAllowed?(): boolean;
  lastCheckedAt?(): number | null;
  lastCheckSource?(): UpdateCheckSource;
  downloadUpdate(signal?: AbortSignal, reportMethod?: (method: UpdateDownloadMethod) => void): Promise<unknown>;
  reportsInstallHandoff?: boolean;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean, handedOff?: () => void,
    beforeHandoff?: () => void): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

const isCancellation = (error: unknown) =>
  error instanceof Error && ['AbortError', 'CancellationError'].includes(error.name);

export class UpdateService {
  private value: UpdateState;
  private disposed = false;
  private started = false;
  private listeners: Array<[UpdateDriverEvent, (...args: any[]) => void]> = [];
  private cancellation: { cancel(): void } | undefined;
  private checkController?: AbortController;
  private retryCandidate?: string | null;
  private refreshController?: AbortController;
  private refreshJob?: Promise<void>;
  private installCheckJob?: Promise<string | undefined>;
  private refreshedOffer?: string;
  private checkJob?: Promise<UpdateState>;
  private downloadController?: AbortController;
  private downloadJob?: Promise<UpdateState>;
  private downloadVerified = false;
  private disposeJob?: Promise<void>;
  private cleanupFailed = false;
  private installResult?: (outcome: 'cancelled' | 'failure' | 'handed_off') => void;

  constructor(
    private readonly options: {
      currentVersion: string;
      captureOperations?: CaptureOperations;
      autoDownload?: boolean;
      saveAutoDownload?(enabled: boolean): void;
      driver?: UpdateDriver;
      unavailableReason?: string;
      isInterviewActive(): boolean;
      prepareInstall(): Promise<boolean>;
      emit(state: UpdateState): void;
    },
  ) {
    this.value = {
      revision: 0,
      currentVersion: options.currentVersion,
      autoDownload: options.autoDownload ?? true,
      phase: options.driver ? 'idle' : 'unavailable',
      availableVersion: null,
      progress: null,
      lastCheckedAt: null,
      message: options.driver
        ? null
        : (options.unavailableReason ?? '请使用安装版 VoxCue 获取更新。'),
      error: null,
      interviewActive: false,
    };
    const driver = options.driver;
    if (!driver) return;
    driver.autoDownload = false;
    // Installation always requires an explicit click and a successful local save.
    driver.autoInstallOnAppQuit = false;
    driver.allowDowngrade = false;
    driver.allowPrerelease = false;
    this.listen('update-available', (info: { version?: unknown }) => {
      if (this.value.phase !== 'checking') return;
      if (
        typeof info?.version !== 'string' ||
        !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(info.version) ||
        info.version.length > 80
      ) {
        this.change({ phase: 'error', error: '更新版本信息无效，请稍后重试。' });
        return;
      }
      if (this.value.retryInstallCheck) {
        // Keep the candidate private until the ordinary check and local verification finish.
        this.retryCandidate = info.version;
        return;
      }
      this.change({
        phase: 'available',
        availableVersion: info.version,
        lastCheckedAt: driver.lastCheckedAt ? driver.lastCheckedAt() : Date.now(),
      });
    });
    this.listen('update-not-available', () => {
      if (this.value.retryInstallCheck && this.value.phase === 'checking') {
        this.retryCandidate = null;
        return;
      }
      if (this.value.phase === 'checking' || (this.value.phase === 'available' && this.checkController))
        this.change({
          phase: 'idle',
          availableVersion: null,
          lastCheckedAt: driver.lastCheckedAt ? driver.lastCheckedAt() : Date.now(),
        });
    });
    this.listen('download-progress', (progress: { percent?: unknown }) => {
      if (
        this.value.phase === 'downloading' &&
        !this.downloadController?.signal.aborted &&
        typeof progress?.percent === 'number' &&
        Number.isFinite(progress.percent)
      )
        this.change({ progress: Math.max(0, Math.min(100, progress.percent)) });
    });
    this.listen('update-downloaded', () => {
      if (this.value.phase === 'downloading' && !this.downloadController?.signal.aborted) {
        this.downloadVerified = true;
        this.change({ phase: 'downloaded', progress: 100, error: null });
      }
    });
    this.listen('download-invalidated', () => {
      if (this.value.phase === 'installing') {
        this.installResult?.('failure');
        if (this.refreshedOffer) return this.applyRefreshedOffer(this.refreshedOffer);
        this.change({ phase: 'available', progress: null, error: '更新下载或校验失败，请重试下载。' });
      }
    });
    this.listen('error', () => {
      if (this.value.phase === 'downloading' && this.downloadController?.signal.aborted) return;
      if (!['checking', 'downloading', 'installing'].includes(this.value.phase)) return;
      this.fail(this.value.phase);
    });
  }

  state(): UpdateState {
    return { ...this.value, interviewActive: this.options.isInterviewActive() };
  }

  refresh() {
    this.change({});
  }

  restoreAutoDownload(enabled: boolean) {
    this.change({ autoDownload: enabled });
    this.maybeDownload();
  }

  setAutoDownload(enabled: boolean) {
    if (this.disposed) return this.state();
    try {
      this.options.saveAutoDownload?.(enabled);
      this.change({ autoDownload: enabled, error: this.value.retryInstallCheck ? this.value.error : null });
    } catch {
      this.change({ error: '自动下载设置未能保存，请重试。' });
      return this.state();
    }
    this.maybeDownload();
    return this.state();
  }

  private maybeDownload() {
    if (
      this.disposed ||
      this.checkController ||
      !this.value.autoDownload ||
      this.value.phase !== 'available'
    )
      return;
    try {
      if (this.options.driver?.isAutomaticDownloadAllowed?.() !== false) void this.download();
    } catch {
      this.fail('downloading');
    }
  }

  private listen(event: UpdateDriverEvent, listener: (...args: any[]) => void) {
    const guarded = (...args: any[]) => {
      if (!this.disposed) listener(...args);
    };
    this.listeners.push([event, guarded]);
    this.options.driver!.on(event, guarded);
  }

  private change(value: Partial<UpdateState>) {
    if (this.disposed) return;
    this.value = { ...this.value, ...value, revision: this.value.revision + 1 };
    if (this.value.phase !== 'installing') delete this.value.installCheck;
    if (this.value.phase !== 'error' && this.value.phase !== 'checking') delete this.value.retryInstallCheck;
    this.options.emit(this.state());
  }

  private fail(phase: string) {
    if (phase === 'installing') {
      this.installResult?.('failure');
      if (this.refreshedOffer) return this.applyRefreshedOffer(this.refreshedOffer);
      if (this.value.installCheck) {
        this.refreshController?.abort();
        this.change({ phase: 'error', retryInstallCheck: true, availableVersion: null, progress: null,
          error: '安装前检查更新失败，请重新检查更新。' });
        return;
      }
    }
    this.change({
      phase: phase === 'installing' ? 'downloaded' : 'error',
      error:
        phase === 'checking'
          ? '检查更新失败，请检查网络连接或稍后重试。'
          : phase === 'downloading'
            ? '更新下载或校验失败，请重试下载。'
            : '更新尚未安装，窗口已保留。请确认聊天已保存后重试。',
    });
  }

  async start() {
    if (this.started || this.disposed || !this.options.driver) return;
    this.started = true;
    const initial = await this.check();
    if (this.downloadJob) await this.downloadJob;
    else if (!this.disposed && !this.downloadVerified && initial.phase === 'downloaded' && this.value.phase === 'downloaded' &&
        this.options.driver.lastCheckSource?.() === 'cache' && this.options.driver.refreshDownloadedUpdate &&
        (initial.lastCheckedAt === null || Date.now() - initial.lastCheckedAt >= updateInterval)) {
      const controller = new AbortController();
      this.refreshController = controller;
      this.refreshJob = this.refreshDownloaded(controller.signal).finally(() => {
        this.refreshController = undefined;
        this.refreshJob = undefined;
      });
    }
  }

  private async refreshDownloaded(signal: AbortSignal) {
    const driver = this.options.driver!;
    try {
      // Finish offline restoration before starting even the attempt journal.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (signal.aborted || this.state().phase !== 'downloaded') return;
      const replacement = await driver.refreshDownloadedUpdate!(signal);
      if (signal.aborted || !['downloaded', 'installing', 'available'].includes(this.value.phase)) return;
      if (!replacement) {
        const lastCheckedAt = driver.lastCheckedAt?.() ?? this.value.lastCheckedAt;
        if (lastCheckedAt !== this.value.lastCheckedAt) this.change({ lastCheckedAt });
      } else if (this.value.phase === 'installing') {
        // Do not rebind the native updater under a confirmation or save sheet.
        this.refreshedOffer = replacement;
      } else this.applyRefreshedOffer(replacement);
    } catch {
      // Connectivity is optional. The original installer is verified again on install.
    }
  }

  private async applyRefreshedOffer(replacement: string) {
    this.refreshedOffer = undefined;
    if (compareVersions(replacement, this.value.currentVersion) <= 0) {
      this.change({ phase: 'idle', progress: null, availableVersion: null, error: null,
        lastCheckedAt: this.options.driver!.lastCheckedAt?.() ?? this.value.lastCheckedAt });
    } else {
      // A driver can emit downloaded before its check or download promise settles.
      // Rebind only after it releases the previous offer.
      if (this.checkJob) await this.checkJob;
      if (this.downloadJob) await this.downloadJob;
      return this.runCheck(false, replacement);
    }
  }

  check(force = false) {
    return this.runCheck(force);
  }

  private runCheck(force: boolean, replacement?: string) {
    if (
      this.disposed ||
      this.checkController ||
      this.downloadJob ||
      !this.options.driver ||
      (!replacement && !['idle', 'available', 'error'].includes(this.value.phase))
    )
      return Promise.resolve(this.state());
    const controller = new AbortController();
    const scope = this.options.captureOperations?.();
    this.checkController = controller;
    const retry = !!this.value.retryInstallCheck;
    this.retryCandidate = undefined;
    this.change(replacement
      ? { phase: 'available', availableVersion: replacement, lastCheckedAt: this.options.driver.lastCheckedAt?.() ?? null,
          error: null, progress: null }
      : { phase: 'checking', error: null, progress: null });
    this.checkJob = (async () => {
      let restoring = false;
      let checked = false;
      let targetVersion: string | undefined;
      try {
        const result = await this.options.driver!.checkForUpdates(force || retry);
        if (this.disposed) {
          try {
            result?.cancellationToken?.cancel();
          } catch {
            this.cleanupFailed = true;
          }
        } else this.cancellation = result?.cancellationToken;
        if (this.disposed) return;
        const candidate = retry && this.value.phase === 'checking' ? this.retryCandidate : undefined;
        if (this.value.phase === 'checking' && candidate === undefined) this.fail('checking');
        checked = candidate !== undefined || ['idle', 'available'].includes(this.value.phase);
        const version = candidate ?? (this.value.phase === 'available' ? this.value.availableVersion : null);
        if (version) targetVersion = updateTargetVersion(version);
        if (version && this.options.driver!.restoreDownloadedUpdate) {
          restoring = true;
          const restored = await this.options.driver!.restoreDownloadedUpdate(controller.signal);
          if (this.disposed || controller.signal.aborted || (retry && this.value.phase !== 'checking')) return;
          if (restored) {
            this.change({ phase: 'downloaded', availableVersion: version, progress: 100, error: null,
              lastCheckedAt: this.options.driver!.lastCheckedAt?.() ?? this.value.lastCheckedAt });
            scope?.record({ type: 'update_operation', action: 'download', method: 'cached', outcome: 'success' });
            if (targetVersion) scope?.record({ type: 'update_delivery', stage: 'download', method: 'cached', result: 'success', targetVersion });
            return;
          }
        }
        if (candidate !== undefined) {
          this.change({ phase: candidate ? 'available' : 'idle', availableVersion: candidate,
            lastCheckedAt: this.options.driver!.lastCheckedAt?.() ?? Date.now(), error: null });
        }
      } catch (error) {
        if (restoring && targetVersion) scope?.record({ type: 'update_delivery', stage: 'download', method: 'cached',
          result: controller.signal.aborted ? 'cancelled' : 'failure', targetVersion });
        if (restoring) scope?.record({ type: 'update_operation', action: 'download', method: 'cached',
          outcome: controller.signal.aborted ? 'cancelled' : 'failure' });
        if (this.disposed) {
          if (restoring && !isCancellation(error)) this.cleanupFailed = true;
        } else if (
          (!controller.signal.aborted || !isCancellation(error)) &&
          this.value.phase === (!retry && (restoring || replacement) ? 'available' : 'checking')
        ) {
          this.fail(restoring && !retry ? 'downloading' : 'checking');
        }
      } finally {
        const source = this.options.driver!.lastCheckSource?.() ?? 'unknown';
        if (targetVersion) scope?.record({ type: 'update_delivery', stage: 'check', result: 'available', source, targetVersion });
        else if (!checked || this.value.phase === 'idle') scope?.record({ type: 'update_delivery', stage: 'check',
          result: checked ? 'up_to_date' : controller.signal.aborted ? 'cancelled' : 'failure', source });
        scope?.record({ type: 'update_operation', action: 'check',
          outcome: checked ? 'success' : controller.signal.aborted ? 'cancelled' : 'failure' });
      }
    })()
      .finally(() => {
        this.retryCandidate = undefined;
        this.checkController = undefined;
        this.checkJob = undefined;
      })
      .then(() => {
        this.maybeDownload();
        return this.state();
      });
    return this.checkJob;
  }

  download(): Promise<UpdateState> {
    if (this.value.retryInstallCheck) return Promise.resolve(this.state());
    if (this.downloadJob) return this.downloadJob;
    // Revalidation during installation can invalidate the ZIP while the
    // original refresh is still checking whether this offer was withdrawn.
    if (this.refreshJob && this.value.phase === 'available' && !this.checkController) {
      const offered = this.value.availableVersion;
      return this.refreshJob.then(() =>
        this.value.availableVersion === offered ? this.download() : this.state());
    }
    // A manual click during local cache verification waits for that result.
    // A reusable installer must never race a new HTTP download.
    if (this.checkController) {
      const offered = this.value.availableVersion;
      return (
        this.checkJob?.then((state) =>
          (!offered || offered === state.availableVersion) &&
          ['available', 'downloading'].includes(state.phase) ? this.download() : state,
        ) ?? Promise.resolve(this.state())
      );
    }
    if (
      this.disposed ||
      !this.options.driver ||
      !this.value.availableVersion ||
      !['available', 'error'].includes(this.value.phase)
    )
      return Promise.resolve(this.state());
    // A failed offer may have been withdrawn or replaced. A deliberate retry
    // refreshes it first. Manual downloads never silently accept a new version.
    if (this.value.phase === 'error') {
      const offered = this.value.availableVersion;
      return this.check(true).then(state => {
        if (this.downloadJob) return this.downloadJob;
        return state.phase === 'available' && state.availableVersion === offered ? this.download() : state;
      });
    }
    const controller = new AbortController();
    const scope = this.options.captureOperations?.();
    let method: UpdateDownloadMethod = 'unknown';
    const targetVersion = updateTargetVersion(this.value.availableVersion);
    this.downloadController = controller;
    this.downloadVerified = false;
    this.change({ phase: 'downloading', progress: 0, error: null });
    this.downloadJob = (async () => {
      try {
        await this.options.driver!.downloadUpdate(controller.signal, value => { method = value; });
        if (!this.disposed && !controller.signal.aborted && this.value.phase === 'downloading')
          this.fail('downloading');
      } catch (error) {
        if (this.disposed && controller.signal.aborted && !isCancellation(error))
          this.cleanupFailed = true;
        if (
          (!controller.signal.aborted || !isCancellation(error)) &&
          this.value.phase === 'downloading'
        )
          this.fail('downloading');
      }
      if (controller.signal.aborted && this.value.phase === 'downloading')
        this.change({ phase: 'available', progress: null, error: null });
      return this.state();
    })().finally(() => {
      const outcome = this.downloadVerified ? 'success' : controller.signal.aborted ? 'cancelled' : 'failure';
      scope?.record({ type: 'update_operation', action: 'download', method, outcome });
      if (targetVersion) scope?.record({ type: 'update_delivery', stage: 'download', method, result: outcome, targetVersion });
      this.downloadController = undefined;
      this.downloadJob = undefined;
    });
    return this.downloadJob;
  }

  cancel() {
    this.downloadController?.abort();
    return this.downloadJob ?? Promise.resolve(this.state());
  }

  async install() {
    if (this.disposed || !this.options.driver || this.value.phase !== 'downloaded')
      return this.state();
    if (this.options.isInterviewActive()) {
      this.change({ error: '面试进行中，请结束面试后重启并更新。' });
      return this.state();
    }
    const scope = this.options.captureOperations?.();
    const targetVersion = updateTargetVersion(this.value.availableVersion);
    const controller = new AbortController();
    const finish = (outcome: 'cancelled' | 'failure' | 'handed_off') => {
      if (this.installResult !== finish) return;
      this.installResult = undefined;
      controller.abort();
      if (outcome === 'handed_off') {
        this.refreshController?.abort();
        this.refreshedOffer = undefined;
      }
      scope?.record({ type: 'update_operation', action: 'install', outcome });
      if (targetVersion) scope?.record({ type: 'update_delivery', stage: 'install', result: outcome, targetVersion });
    };
    this.installResult = finish;
    this.change({ phase: 'installing', installCheck: 'pending', error: null });
    const reveal = setTimeout(() => {
      if (!controller.signal.aborted) this.change({ installCheck: 'visible' });
    }, 200);
    let replacement: string | undefined;
    try {
      this.installCheckJob = this.options.driver.recheckInstall(controller.signal);
      replacement = await this.installCheckJob;
    } catch {
      if (!controller.signal.aborted) await this.fail('installing');
      return this.state();
    } finally {
      clearTimeout(reveal);
    }
    if (controller.signal.aborted) return this.state();
    replacement ??= this.refreshedOffer;
    if (replacement) {
      finish('cancelled');
      await this.applyRefreshedOffer(replacement);
      return this.state();
    }
    if (this.options.isInterviewActive()) {
      finish('cancelled');
      this.change({ phase: 'downloaded', error: '面试进行中，请结束面试后重启并更新。' });
      return this.state();
    }
    this.change({ installCheck: undefined,
      lastCheckedAt: this.options.driver.lastCheckedAt?.() ?? this.value.lastCheckedAt });
    try {
      const ready = await this.options.prepareInstall();
      if (this.disposed || this.installResult !== finish) return this.state();
      if (this.refreshedOffer) {
        // Approval only covers the package that was visible when the user clicked.
        finish('cancelled');
        this.applyRefreshedOffer(this.refreshedOffer);
      } else if (this.options.isInterviewActive()) {
        finish('cancelled');
        this.change({ phase: 'downloaded', error: '面试进行中，请结束面试后重启并更新。' });
      } else if (!ready) {
        finish('cancelled');
        this.change({ phase: 'downloaded' });
      } else {
        // Validation and native preparation may be slow. Check again at the
        // last cancellable point, without waiting for an outstanding lookup.
        const beforeHandoff = () => {
          if (this.installResult !== finish || this.refreshedOffer || this.options.isInterviewActive())
            throw Error('Update installation no longer authorized');
        };
        const handedOff = this.options.driver.reportsInstallHandoff ? () => finish('handed_off') : undefined;
        await this.options.driver.quitAndInstall(false, true, handedOff, beforeHandoff);
        if (!handedOff) finish('handed_off');
      }
    } catch {
      if (this.installResult === finish && this.state().phase === 'installing') this.fail('installing');
    }
    return this.state();
  }

  dispose(): Promise<void> {
    if (this.disposeJob) return this.disposeJob;
    this.disposed = true;
    this.installResult?.('cancelled');
    this.checkController?.abort();
    this.refreshController?.abort();
    this.downloadController?.abort();
    try {
      this.cancellation?.cancel();
    } catch {
      this.cleanupFailed = true;
    }
    for (const [event, listener] of this.listeners)
      this.options.driver?.removeListener(event, listener);
    this.listeners = [];
    let cleanup: Promise<void>;
    try {
      cleanup = Promise.resolve(this.options.driver?.dispose?.());
    } catch {
      cleanup = Promise.reject(new Error('更新清理失败，请重试退出。'));
    }
    this.disposeJob = Promise.allSettled([this.checkJob, this.refreshJob, this.downloadJob,
      this.installCheckJob?.catch(() => {}), cleanup]).then(
      (results) => {
        if (this.cleanupFailed || results.some((result) => result.status === 'rejected'))
          throw new Error('更新清理失败，请重试退出。');
      },
    );
    return this.disposeJob;
  }
}
