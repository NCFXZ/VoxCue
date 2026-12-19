import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { UpdateService, type UpdateDriver } from '../../../shared/electron/backend/updates/service';
import { updateInterval } from '../../electron/backend/updates/cache';
import type { UpdateDownloadMethod } from '../../electron/contracts/telemetryOperations';

class Driver extends EventEmitter implements UpdateDriver {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowDowngrade = true;
  allowPrerelease = true;
  cancel = vi.fn();
  dispose = vi.fn();
  checkForUpdates = vi.fn(async (_force?: boolean) => {
    this.emit('update-available', { version: '0.2.0', releaseNotes: '<script>private</script>' });
    return { cancellationToken: { cancel: this.cancel } };
  });
  restoreDownloadedUpdate = vi.fn(async (_signal?: AbortSignal) => false);
  refreshDownloadedUpdate = vi.fn<(_signal: AbortSignal) => Promise<string | undefined>>(async () => undefined);
  recheckInstall = vi.fn<(_signal: AbortSignal) => Promise<string | undefined>>(async () => undefined);
  isAutomaticDownloadAllowed = vi.fn(() => true);
  lastCheckedAt = vi.fn<() => number | null>(() => Date.now());
  lastCheckSource = vi.fn<() => 'network' | 'cache' | 'unknown'>(() => 'network');
  downloadUpdate = vi.fn(async (_signal?: AbortSignal, _report?: (method: UpdateDownloadMethod) => void) => {
    this.emit('update-downloaded');
  });
  quitAndInstall = vi.fn();
  reportsInstallHandoff = false;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function setup(autoDownload = true) {
  const driver = new Driver();
  const record = vi.fn();
  const emit = vi.fn();
  const prepareInstall = vi.fn(async () => true);
  const context = { interview: false };
  const saveAutoDownload = vi.fn();
  const service = new UpdateService({
    captureOperations: () => ({ record }),
    currentVersion: '0.1.0',
    autoDownload,
    saveAutoDownload,
    driver,
    emit,
    prepareInstall,
    isInterviewActive: () => context.interview,
  });
  return { driver, emit, prepareInstall, context, service, saveAutoDownload, record };
}

async function refreshingCachedOffer() {
  const s = setup(false);
  const request = deferred<string | undefined>();
  s.driver.lastCheckedAt.mockReturnValue(Date.now() - updateInterval);
  s.driver.lastCheckSource.mockReturnValue('cache');
  s.driver.restoreDownloadedUpdate.mockResolvedValueOnce(true);
  s.driver.refreshDownloadedUpdate.mockReturnValue(request.promise);
  await s.service.start();
  await new Promise<void>(resolve => setImmediate(resolve));
  const signal = s.driver.refreshDownloadedUpdate.mock.calls[0][0];
  return { ...s, signal, request };
}

describe('应用更新生命周期', () => {
  it.each([199, 200, 3000])('安装复核等待 %i 毫秒时防闪烁，重复点击只交接一次', async elapsed => {
    vi.useFakeTimers();
    const s = setup();
    try {
      await s.service.start();
      const checked = deferred<string | undefined>();
      const saved = deferred<boolean>();
      s.driver.recheckInstall.mockReturnValueOnce(checked.promise);
      s.prepareInstall.mockReturnValueOnce(saved.promise);
      s.emit.mockClear();
      const install = s.service.install();
      await s.service.install();
      await vi.advanceTimersByTimeAsync(199);
      expect(s.service.state()).toMatchObject({ phase: 'installing', installCheck: 'pending' });
      await vi.advanceTimersByTimeAsync(elapsed - 199);
      if (elapsed >= 200) expect(s.service.state().installCheck).toBe('visible');
      expect(s.prepareInstall).not.toHaveBeenCalled();
      await s.service.install();
      expect(s.driver.recheckInstall).toHaveBeenCalledOnce();
      checked.resolve(undefined);
      await vi.advanceTimersByTimeAsync(400);
      expect(s.emit.mock.calls.map(([state]) => state.installCheck)).toEqual(
        elapsed < 200 ? ['pending', undefined] : ['pending', 'visible', undefined]);
      expect(s.prepareInstall).toHaveBeenCalledOnce();
      expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
      saved.resolve(true);
      await install;
      expect(s.driver.quitAndInstall).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await s.service.dispose();
    }
  });
  it.each(['interview', 'dispose', 'invalid'])('复核期间发生 %s 不进入保存和安装', async event => {
    const s = setup();
    await s.service.start();
    const checked = deferred<string | undefined>();
    s.driver.recheckInstall.mockReturnValueOnce(checked.promise);
    const pending = s.service.install();
    const signal = s.driver.recheckInstall.mock.calls[0][0];
    if (event === 'interview') s.context.interview = true;
    const count = s.emit.mock.calls.length;
    if (event === 'dispose') {
      const disposing = s.service.dispose();
      expect(signal.aborted).toBe(true);
      checked.resolve('0.3.0');
      await disposing;
    } else if (event === 'invalid') checked.reject(Error('malformed manifest'));
    else checked.resolve(undefined);
    const state = await pending;
    if (event === 'dispose') expect(s.emit).toHaveBeenCalledTimes(count);
    else {
      if (event === 'invalid') expect(state).toMatchObject({
        phase: 'error', retryInstallCheck: true, availableVersion: null, progress: null,
        error: '安装前检查更新失败，请重新检查更新。',
      });
      else expect(state).toMatchObject({ phase: 'downloaded', error: expect.stringContaining('面试进行中') });
      expect(state.installCheck).toBeUndefined();
    }
    expect(s.prepareInstall).not.toHaveBeenCalled();
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
    await s.service.dispose();
  });
  it('复核失败后先检查再验包，未完成和失败的候选不暴露下载入口', async () => {
    const s = setup(false);
    await s.service.check();
    await s.service.download();
    s.driver.recheckInstall.mockRejectedValueOnce(Error('bad release signature'));
    await s.service.install();
    s.emit.mockClear();
    await s.service.install();
    await s.service.download();
    expect(s.driver.recheckInstall).toHaveBeenCalledOnce();
    expect(s.driver.checkForUpdates).toHaveBeenCalledOnce();
    s.driver.checkForUpdates.mockImplementationOnce(async () => {
      s.driver.emit('update-available', { version: '0.3.0' });
      throw Error('incomplete check');
    });
    expect(await s.service.check()).toMatchObject({
      phase: 'error', availableVersion: null, progress: null, retryInstallCheck: true,
    });
    s.driver.restoreDownloadedUpdate.mockRejectedValueOnce(Error('cache unavailable'));
    expect(await s.service.check()).toMatchObject({ phase: 'error', availableVersion: null, retryInstallCheck: true });
    const verified = deferred<boolean>();
    s.driver.restoreDownloadedUpdate.mockReturnValueOnce(verified.promise);
    const retry = s.service.check();
    await Promise.resolve();
    await s.service.check();
    await s.service.install();
    await s.service.download();
    expect(s.service.state()).toMatchObject({ phase: 'checking', availableVersion: null, retryInstallCheck: true });
    expect(s.driver.checkForUpdates.mock.calls.map(([force]) => force)).toEqual([false, true, true, true]);
    expect(s.emit.mock.calls.every(([state]) => !state.availableVersion && state.retryInstallCheck)).toBe(true);
    verified.resolve(true);
    expect(await retry).toMatchObject({ phase: 'downloaded', availableVersion: '0.2.0', progress: 100, error: null });
    expect(s.service.state().retryInstallCheck).toBeUndefined();
    expect(s.driver.downloadUpdate).toHaveBeenCalledOnce();
    expect(s.prepareInstall).not.toHaveBeenCalled();
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
    s.prepareInstall.mockResolvedValueOnce(false);
    expect((await s.service.install()).phase).toBe('downloaded');
    expect(s.driver.recheckInstall).toHaveBeenCalledTimes(2);
    expect(s.prepareInstall).toHaveBeenCalledOnce();
    await s.service.dispose();
  });
  it.each([true, false])('普通重查可超过三秒，取得新版本后按自动下载偏好处理 (%s)', async automatic => {
    const s = setup(false);
    await s.service.check();
    await s.service.download();
    s.driver.recheckInstall.mockRejectedValueOnce(Error('invalid signature'));
    await s.service.install();
    s.service.setAutoDownload(automatic);
    expect(s.service.state().error).toBe('安装前检查更新失败，请重新检查更新。');
    vi.useFakeTimers();
    try {
      s.driver.checkForUpdates.mockImplementationOnce(async () => {
        await new Promise(resolve => setTimeout(resolve, 4200));
        s.driver.emit('update-available', { version: '0.3.0' });
        return { cancellationToken: { cancel() {} } };
      });
      const retry = s.service.check();
      await vi.advanceTimersByTimeAsync(4100);
      expect(s.service.state()).toMatchObject({ phase: 'checking', retryInstallCheck: true });
      await vi.advanceTimersByTimeAsync(100);
      await retry;
      expect(s.service.state()).toMatchObject({
        phase: automatic ? 'downloaded' : 'available', availableVersion: '0.3.0', error: null,
      });
      expect(s.service.state().retryInstallCheck).toBeUndefined();
      expect(s.driver.downloadUpdate).toHaveBeenCalledTimes(automatic ? 2 : 1);
      expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await s.service.dispose();
    }
  });
  it('替换结果等待下载驱动退出后重新绑定，旧确认不沿用', async () => {
    const s = setup(false);
    await s.service.check();
    const release = deferred<void>();
    s.driver.downloadUpdate.mockImplementationOnce(async () => {
      s.driver.emit('update-downloaded');
      await release.promise;
    });
    const download = s.service.download();
    s.driver.recheckInstall.mockResolvedValueOnce('0.2.0');
    const install = s.service.install();
    await Promise.resolve();
    release.resolve();
    await download;
    expect(await install).toMatchObject({ phase: 'available', availableVersion: '0.2.0' });
    expect(s.driver.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(s.prepareInstall).not.toHaveBeenCalled();
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
    await s.service.dispose();
  });
  it.each([
    ['未过期', true, 1_000, 0], ['时钟回拨', true, -1_000, 0],
    ['过期', true, updateInterval, 1], ['刚下载', false, updateInterval, 0],
  ] as const)('仅启动恢复过期安装包时静默复核（%s）', async (_label, cached, age, expected) => {
    const s = setup();
    s.driver.lastCheckedAt.mockReturnValue(Date.now() - age);
    s.driver.lastCheckSource.mockReturnValue('cache');
    s.driver.restoreDownloadedUpdate.mockResolvedValue(cached);
    await s.service.start();
    await s.service.start();
    expect(s.driver.refreshDownloadedUpdate).not.toHaveBeenCalled();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(s.driver.refreshDownloadedUpdate).toHaveBeenCalledTimes(expected);
    expect(s.service.state()).toMatchObject({ phase: 'downloaded', error: null });
    expect(s.emit.mock.calls.map(([state]) => state.phase).filter(phase => phase === 'checking')).toHaveLength(1);
    await s.service.dispose();
  });
  it.each(['install', 'dispose'] as const)('后台复核不阻止 %s，迟到结果不得覆盖新状态', async action => {
    const s = await refreshingCachedOffer();
    expect(s.service.state().phase).toBe('downloaded');
    const pending = s.service[action]();
    expect(s.signal.aborted).toBe(action === 'dispose');
    if (action === 'install') {
      await pending;
      expect(s.driver.quitAndInstall).toHaveBeenCalledOnce();
    }
    expect(s.signal.aborted).toBe(true);
    s.request.resolve('0.3.0');
    await pending;
    await s.service.dispose();
    expect(s.driver.checkForUpdates).toHaveBeenCalledOnce();
    expect(s.service.state().availableVersion).toBe('0.2.0');
  });
  it.each(['cancel', 'save failure', 'interview', 'driver failure'])(
    'keeps the original refresh alive after %s and retires a withdrawn release', async reason => {
      const s = await refreshingCachedOffer();
      s.prepareInstall.mockImplementationOnce(async () => {
        if (reason === 'save failure') throw Error('save failed');
        if (reason === 'interview') s.context.interview = true;
        return reason !== 'cancel';
      });
      if (reason === 'driver failure') s.driver.quitAndInstall.mockRejectedValueOnce(Error('failed'));
      expect((await s.service.install()).phase).toBe('downloaded');
      expect(s.signal.aborted).toBe(false);
      s.request.resolve('0.1.0');
      await new Promise<void>(resolve => setImmediate(resolve));
      s.context.interview = false;
      expect(await s.service.install()).toMatchObject({ phase: 'idle', availableVersion: null });
      expect(s.prepareInstall).toHaveBeenCalledOnce();
      expect(s.driver.quitAndInstall).toHaveBeenCalledTimes(reason === 'driver failure' ? 1 : 0);
      expect(s.driver.refreshDownloadedUpdate).toHaveBeenCalledOnce();
      await s.service.dispose();
    });
  it.each(['confirm', 'cancel', 'save failure'])(
    'never transfers approval to a replacement discovered during %s', async action => {
      const s = await refreshingCachedOffer();
      const prompt = deferred<boolean>();
      s.prepareInstall.mockReturnValueOnce(prompt.promise);
      const pending = s.service.install();
      s.request.resolve('0.3.0');
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(s.service.state()).toMatchObject({ phase: 'installing', availableVersion: '0.2.0' });
      expect(s.driver.checkForUpdates).toHaveBeenCalledOnce();
      if (action === 'save failure') prompt.reject(Error('save failed'));
      else prompt.resolve(action === 'confirm');
      await pending;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(s.service.state()).toMatchObject({ phase: 'available', availableVersion: '0.3.0' });
      expect(s.driver.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
      expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
      await s.service.dispose();
    });
  it.each([undefined, '0.1.0'])('checks a pending offer before redownloading a damaged ZIP (%s)', async replacement => {
    const s = await refreshingCachedOffer();
    s.driver.quitAndInstall.mockImplementationOnce(() => s.driver.emit('download-invalidated'));
    expect((await s.service.install()).phase).toBe('available');
    const retry = s.service.download();
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    s.request.resolve(replacement);
    expect((await retry).phase).toBe(replacement ? 'idle' : 'downloaded');
    expect(s.driver.downloadUpdate).toHaveBeenCalledTimes(replacement ? 0 : 1);
    await s.service.dispose();
  });
  it('keeps an uncommitted native install bound to its original package and applies withdrawal on rejection', async () => {
    const s = await refreshingCachedOffer();
    s.driver.reportsInstallHandoff = true;
    await s.service.install();
    expect(s.signal.aborted).toBe(false);
    s.request.resolve('0.1.0');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(s.service.state().phase).toBe('installing');
    s.driver.emit('error', Error('native handoff rejected'));
    expect(s.service.state()).toMatchObject({ phase: 'idle', availableVersion: null });
    await s.service.dispose();
  });
  it('keeps confirmed offers, no-update checks, cached downloads and handoffs distinct by release', async () => {
    const s = setup(false);
    s.driver.lastCheckSource.mockReturnValueOnce('network').mockReturnValueOnce('cache');
    s.driver.checkForUpdates.mockImplementationOnce(async () => {
      s.driver.emit('update-not-available');
      return { cancellationToken: { cancel() {} } };
    }).mockImplementationOnce(async () => {
      s.driver.emit('update-available', { version: '1.5.1+build.12' });
      return { cancellationToken: { cancel() {} } };
    });
    await s.service.check();
    s.driver.restoreDownloadedUpdate.mockResolvedValueOnce(true);
    await s.service.check();
    await s.service.install();
    expect(s.record.mock.calls.flat().filter(event => event.type === 'update_delivery')).toEqual([
      { type: 'update_delivery', stage: 'check', result: 'up_to_date', source: 'network' },
      { type: 'update_delivery', stage: 'download', result: 'success', method: 'cached', targetVersion: '1.5.1' },
      { type: 'update_delivery', stage: 'check', result: 'available', source: 'cache', targetVersion: '1.5.1' },
      { type: 'update_delivery', stage: 'install', result: 'handed_off', targetVersion: '1.5.1' },
    ]);
  });
  it('retains a verified download outcome if installation starts before its driver call returns', async () => {
    const s = setup(false);
    await s.service.check();
    const returned = deferred<void>();
    s.driver.downloadUpdate.mockImplementationOnce(async () => {
      s.driver.emit('update-downloaded');
      await returned.promise;
    });
    const pending = s.service.download();
    await s.service.install();
    returned.resolve();
    await pending;
    expect(s.record.mock.calls.flat()).toContainEqual({ type: 'update_operation', action: 'download', method: 'unknown', outcome: 'success' });
  });
  it('records one terminal check, one download method after fallback and the actual native handoff', async () => {
    const s = setup(false);
    s.driver.checkForUpdates.mockRejectedValueOnce(Error('private check error'));
    await s.service.check();
    await s.service.check();
    s.driver.downloadUpdate.mockImplementationOnce(async (_signal, report) => {
      report?.('delta');
      report?.('full_fallback');
      s.driver.emit('download-progress', { percent: 30 });
      s.driver.emit('update-downloaded');
    });
    await Promise.all([s.service.download(), s.service.download()]);
    s.driver.reportsInstallHandoff = true;
    let commit!: () => void;
    s.driver.quitAndInstall.mockImplementation((_silent, _force, done) => { commit = done; });
    await s.service.install();
    s.driver.emit('error', Error('private native error'));
    const retired = commit;
    await s.service.install();
    retired();
    expect(s.record.mock.calls.flat()).not.toContainEqual(expect.objectContaining({ outcome: 'handed_off' }));
    commit();
    commit();
    expect(s.record.mock.calls.flat().filter(event => event.type === 'update_operation')).toEqual([
      { type: 'update_operation', action: 'check', outcome: 'failure' }, { type: 'update_operation', action: 'check', outcome: 'success' },
      { type: 'update_operation', action: 'download', method: 'full_fallback', outcome: 'success' },
      { type: 'update_operation', action: 'install', outcome: 'failure' }, { type: 'update_operation', action: 'install', outcome: 'handed_off' },
    ]);
  });
  it('关闭自动下载只提示更新；重新开启后下载但不会自动安装', async () => {
    const s = setup(false);
    await s.service.start();
    expect(s.service.state()).toMatchObject({ phase: 'available', autoDownload: false });
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    s.service.setAutoDownload(true);
    expect(s.saveAutoDownload).toHaveBeenCalledExactlyOnceWith(true);
    expect(s.driver.downloadUpdate).toHaveBeenCalledTimes(1);
    expect(s.service.state()).toMatchObject({ phase: 'downloaded', autoDownload: true });
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
  });
  it('检查过程中关闭开关会阻止随后自动下载，手动下载仍可使用', async () => {
    const s = setup();
    let finish!: () => void;
    s.driver.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            s.driver.emit('update-available', { version: '0.2.0' });
            resolve(null as any);
          };
        }),
    );
    const checking = s.service.check();
    s.service.setAutoDownload(false);
    finish();
    await checking;
    expect(s.service.state()).toMatchObject({ phase: 'available', autoDownload: false });
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    await s.service.download();
    expect(s.service.state().phase).toBe('downloaded');
  });
  it('偏好保存失败保留原开关与下载行为，不误显示已保存', async () => {
    const s = setup(false);
    await s.service.start();
    s.saveAutoDownload.mockImplementation(() => {
      throw Error('/private/config');
    });
    expect(s.service.setAutoDownload(true)).toMatchObject({
      autoDownload: false,
      phase: 'available',
      error: '自动下载设置未能保存，请重试。',
    });
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
  });
  it('启动仅检查与下载；普通退出、面试和下载事件都不会自动安装', async () => {
    const s = setup();
    expect(s.driver.autoDownload).toBe(false);
    expect(s.driver.autoInstallOnAppQuit).toBe(false);
    expect(s.driver.allowDowngrade).toBe(false);
    expect(s.driver.allowPrerelease).toBe(false);
    s.context.interview = true;
    await s.service.start();
    await s.service.start();
    expect(s.driver.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(s.service.state()).toMatchObject({
      phase: 'downloaded',
      availableVersion: '0.2.0',
      interviewActive: true,
    });
    expect(JSON.stringify(s.service.state())).not.toContain('script');
    await s.service.install();
    expect(s.prepareInstall).not.toHaveBeenCalled();
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
    await s.service.dispose();
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
  });
  it('保存成功才允许安装，等待期间并发安装仅执行一次', async () => {
    const s = setup();
    await s.service.start();
    let done!: (value: boolean) => void;
    s.prepareInstall.mockImplementation(
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    const pending = s.service.install();
    await s.service.install();
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
    done(true);
    await pending;
    expect(s.driver.quitAndInstall).toHaveBeenCalledExactlyOnceWith(false, true, undefined, expect.any(Function));
  });
  it('取消、保存失败或保存期间开始面试均保留下载结果，不安装', async () => {
    for (const kind of ['cancel', 'failure', 'interview']) {
      const s = setup();
      await s.service.start();
      s.prepareInstall.mockImplementation(async () => {
        if (kind === 'failure') throw Error('C:/private/session');
        if (kind === 'interview') s.context.interview = true;
        return kind !== 'cancel';
      });
      await s.service.install();
      expect(s.service.state().phase).toBe('downloaded');
      expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
      expect(JSON.stringify(s.service.state())).not.toContain('C:/private');
    }
  });
  it('下载/校验失败明确报错并可重试，不把失败视为已是最新', async () => {
    const s = setup();
    s.driver.downloadUpdate.mockImplementationOnce(async () => {
      throw Error('sha512 mismatch');
    });
    await s.service.start();
    expect(s.service.state()).toMatchObject({ phase: 'error', availableVersion: '0.2.0' });
    await s.service.install();
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
    await s.service.download();
    expect(s.service.state().phase).toBe('downloaded');
  });
  it('rechecks a failed manual download and asks before taking a replacement version', async () => {
    const s = setup(false);
    await s.service.check();
    s.driver.downloadUpdate.mockRejectedValueOnce(Error('withdrawn'));
    expect((await s.service.download()).phase).toBe('error');
    s.driver.checkForUpdates.mockImplementationOnce(async () => {
      await Promise.resolve();
      s.driver.emit('update-available', { version: '0.2.1' });
      return { cancellationToken: { cancel() {} } };
    });
    for (const result of await Promise.all([s.service.download(), s.service.download()]))
      expect(result).toMatchObject({ phase: 'available', availableVersion: '0.2.1' });
    expect(s.driver.checkForUpdates).toHaveBeenLastCalledWith(true);
    expect(s.driver.downloadUpdate).toHaveBeenCalledOnce();
  });
  it('取消下载等待清理，忽略取消后的事件，允许重新下载而不触发安装', async () => {
    const s = setup(false);
    await s.service.check();
    let finish!: () => void;
    let signal!: AbortSignal;
    s.driver.downloadUpdate.mockImplementationOnce((value) => {
      signal = value!;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const pending = s.service.download();
    const cancelled = s.service.cancel();
    expect(signal.aborted).toBe(true);
    s.driver.emit('download-progress', { percent: 99 });
    s.driver.emit('update-downloaded');
    s.driver.emit('error', Error('cancelled'));
    expect(s.service.state()).toMatchObject({ phase: 'downloading', progress: 0, error: null });
    await s.service.check();
    expect(s.service.download()).toBe(pending);
    expect(s.driver.downloadUpdate).toHaveBeenCalledTimes(1);
    finish();
    await cancelled;
    expect(s.service.state()).toMatchObject({ phase: 'available', progress: null, error: null });
    await s.service.download();
    expect(s.service.state().phase).toBe('downloaded');
    await s.service.cancel();
    expect(s.service.state().phase).toBe('downloaded');
    expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
  });
  it('并发检查串行且终止后不接收迟到结果', async () => {
    const s = setup();
    let done!: () => void;
    s.driver.checkForUpdates.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = () => {
            s.driver.emit('update-available', { version: '0.2.0' });
            resolve({ cancellationToken: { cancel: s.driver.cancel } });
          };
        }),
    );
    const pending = s.service.check();
    await s.service.check();
    expect(s.driver.checkForUpdates).toHaveBeenCalledTimes(1);
    const disposed = s.service.dispose();
    const events = s.emit.mock.calls.length;
    done();
    await pending;
    await disposed;
    expect(s.emit).toHaveBeenCalledTimes(events);
    expect(s.driver.cancel).toHaveBeenCalledTimes(1);
    expect(s.driver.listenerCount('update-available')).toBe(0);
    expect(s.driver.dispose).toHaveBeenCalledOnce();
  });
  it('跨启动的完整安装包先离线复原，自动下载关闭也直接显示可安装', async () => {
    for (const automatic of [false, true]) {
      const s = setup(automatic);
      s.driver.restoreDownloadedUpdate.mockImplementationOnce(async (signal) => {
        expect(signal?.aborted).toBe(false);
        s.driver.emit('download-progress', { percent: 50 });
        s.driver.emit('update-downloaded');
        return true;
      });
      await s.service.start();
      expect(s.driver.checkForUpdates).toHaveBeenCalledExactlyOnceWith(false);
      expect(s.driver.restoreDownloadedUpdate).toHaveBeenCalledOnce();
      expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
      expect(s.service.state()).toMatchObject({
        phase: 'downloaded',
        availableVersion: '0.2.0',
        progress: 100,
        autoDownload: automatic,
      });
      expect(s.driver.quitAndInstall).not.toHaveBeenCalled();
      await s.service.install();
      expect(s.prepareInstall).toHaveBeenCalledOnce();
      expect(s.driver.quitAndInstall).toHaveBeenCalledExactlyOnceWith(false, true, undefined, expect.any(Function));
      await s.service.dispose();
    }
  });
  it('缓存重放保留驱动的成功检查时刻，失败或无成功记录不伪造刚检查过', async () => {
    const s = setup(false);
    s.driver.lastCheckedAt.mockReturnValue(123456);
    await s.service.check();
    expect(s.service.state().lastCheckedAt).toBe(123456);
    await s.service.check();
    expect(s.service.state().lastCheckedAt).toBe(123456);
    s.driver.checkForUpdates.mockRejectedValueOnce(Error('network unavailable'));
    await s.service.check();
    expect(s.service.state()).toMatchObject({ phase: 'error', lastCheckedAt: 123456 });
    s.driver.lastCheckedAt.mockReturnValue(null);
    s.driver.checkForUpdates.mockImplementationOnce(async () => {
      s.driver.emit('update-not-available');
      return { cancellationToken: { cancel: s.driver.cancel } };
    });
    const restores = s.driver.restoreDownloadedUpdate.mock.calls.length;
    await s.service.check(true);
    expect(s.service.state()).toMatchObject({
      phase: 'idle',
      availableVersion: null,
      lastCheckedAt: null,
    });
    expect(s.driver.restoreDownloadedUpdate).toHaveBeenCalledTimes(restores);
    await s.service.dispose();
  });
  it('下载冷却阻止启动和开关触发的自动下载，强制检查把force交给驱动解除限制', async () => {
    const s = setup();
    s.driver.isAutomaticDownloadAllowed.mockReturnValue(false);
    await s.service.start();
    expect(s.service.state().phase).toBe('available');
    expect(s.driver.restoreDownloadedUpdate).toHaveBeenCalledOnce();
    s.service.setAutoDownload(false);
    s.service.setAutoDownload(true);
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    s.driver.checkForUpdates.mockImplementationOnce(async (force) => {
      expect(force).toBe(true);
      s.driver.isAutomaticDownloadAllowed.mockReturnValue(true);
      s.driver.emit('update-available', { version: '0.2.0' });
      return { cancellationToken: { cancel: s.driver.cancel } };
    });
    await s.service.check(true);
    expect(s.driver.checkForUpdates).toHaveBeenLastCalledWith(true);
    expect(s.driver.downloadUpdate).toHaveBeenCalledOnce();
    expect(s.service.state().phase).toBe('downloaded');
    await s.service.dispose();
  });
  it('手动下载可绕过自动下载冷却，不取消已验证安装包的阶段保护', async () => {
    const s = setup(false);
    s.driver.isAutomaticDownloadAllowed.mockReturnValue(false);
    await s.service.check();
    await s.service.download();
    expect(s.driver.downloadUpdate).toHaveBeenCalledOnce();
    expect(s.service.state().phase).toBe('downloaded');
    await s.service.check(true);
    expect(s.driver.checkForUpdates).toHaveBeenCalledExactlyOnceWith(false);
    await s.service.dispose();
  });
  it('复原校验期间并发检查与手动/自动下载都不绕过本地恢复', async () => {
    const s = setup(false);
    const restoring = deferred<void>(),
      restored = deferred<boolean>();
    s.driver.restoreDownloadedUpdate.mockImplementationOnce(() => {
      restoring.resolve();
      return restored.promise;
    });
    const check = s.service.check();
    await restoring.promise;
    await s.service.check(true);
    const manual = s.service.download();
    s.service.setAutoDownload(true);
    expect(s.driver.checkForUpdates).toHaveBeenCalledOnce();
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    expect(s.service.state().phase).toBe('available');
    restored.resolve(true);
    await Promise.all([check, manual]);
    expect(s.service.state().phase).toBe('downloaded');
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    await s.service.dispose();
  });
  it('本地无完整安装包才执行等待中的手动下载', async () => {
    const s = setup(false);
    const restoring = deferred<void>(),
      restored = deferred<boolean>();
    s.driver.restoreDownloadedUpdate.mockImplementationOnce(() => {
      restoring.resolve();
      return restored.promise;
    });
    const checking = s.service.check();
    await restoring.promise;
    const manual = s.service.download();
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    restored.resolve(false);
    await Promise.all([checking, manual]);
    expect(s.driver.downloadUpdate).toHaveBeenCalledOnce();
    expect(s.service.state().phase).toBe('downloaded');
    await s.service.dispose();
  });
  it('等待恢复的手动点击不能把恢复异常自动重试为HTTP下载', async () => {
    const s = setup(false);
    const restoring = deferred<void>(),
      restored = deferred<boolean>();
    s.driver.restoreDownloadedUpdate.mockImplementationOnce(() => {
      restoring.resolve();
      return restored.promise;
    });
    const checking = s.service.check();
    await restoring.promise;
    const manual = s.service.download();
    restored.reject(Error('cache cleanup failed'));
    await Promise.all([checking, manual]);
    expect(s.service.state().phase).toBe('error');
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    await s.service.dispose();
  });
  it('本地恢复或清理失败明确报错，不把失败当作无缓存继续自动HTTP下载', async () => {
    const s = setup();
    s.driver.restoreDownloadedUpdate.mockRejectedValueOnce(Error('C:/private/pending'));
    await s.service.start();
    expect(s.service.state()).toMatchObject({
      phase: 'error',
      error: '更新下载或校验失败，请重试下载。',
    });
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
    expect(JSON.stringify(s.service.state())).not.toContain('C:/private');
    await s.service.download();
    expect(s.service.state().phase).toBe('downloaded');
    await s.service.dispose();
  });
  it('取消清理错误不能被已取消的signal吞掉', async () => {
    const s = setup(false);
    await s.service.check();
    const cleanup = deferred<void>();
    s.driver.downloadUpdate.mockImplementationOnce(() => cleanup.promise);
    const pending = s.service.download();
    const cancelled = s.service.cancel();
    cleanup.reject(Error('C:/private/cannot-remove-partial'));
    await Promise.all([pending, cancelled]);
    expect(s.service.state()).toMatchObject({
      phase: 'error',
      error: '更新下载或校验失败，请重试下载。',
    });
    await s.service.dispose();
  });
  it('旧驱动的可选接口缺失与正常CancellationError仍兼容', async () => {
    const s = setup(false);
    Object.assign(s.driver, {
      restoreDownloadedUpdate: undefined,
      isAutomaticDownloadAllowed: undefined,
      lastCheckedAt: undefined,
    });
    await s.service.check();
    expect(s.service.state().lastCheckedAt).toBeTypeOf('number');
    s.driver.downloadUpdate.mockImplementationOnce(
      (signal) =>
        new Promise((_, reject) => {
          signal!.addEventListener(
            'abort',
            () => reject(Object.assign(Error('cancelled'), { name: 'CancellationError' })),
            { once: true },
          );
        }),
    );
    const pending = s.service.download();
    await s.service.cancel();
    await pending;
    expect(s.service.state()).toMatchObject({ phase: 'available', progress: null, error: null });
    await s.service.dispose();
    expect(s.driver.dispose).toHaveBeenCalledOnce();
  });
  it('退出等待本地恢复和驱动清理，期间立即移除监听并拒绝所有迟到状态', async () => {
    const s = setup();
    const restoring = deferred<void>(),
      restored = deferred<boolean>(),
      cleanup = deferred<void>();
    let signal!: AbortSignal;
    s.driver.restoreDownloadedUpdate.mockImplementationOnce((value) => {
      signal = value!;
      restoring.resolve();
      return restored.promise;
    });
    s.driver.dispose.mockReturnValueOnce(cleanup.promise);
    const checking = s.service.check();
    await restoring.promise;
    const disposal = s.service.dispose();
    expect(s.service.dispose()).toBe(disposal);
    expect(signal.aborted).toBe(true);
    expect(s.driver.listenerCount('update-available')).toBe(0);
    expect(s.driver.listenerCount('update-downloaded')).toBe(0);
    const events = s.emit.mock.calls.length;
    let finished = false;
    void disposal.then(() => {
      finished = true;
    });
    s.driver.emit('update-downloaded');
    restored.resolve(true);
    await checking;
    expect(finished).toBe(false);
    cleanup.resolve();
    await disposal;
    expect(finished).toBe(true);
    expect(s.emit).toHaveBeenCalledTimes(events);
    expect(s.driver.downloadUpdate).not.toHaveBeenCalled();
  });
  it('退出取消下载会等清理完成，失败以脱敏错误拒绝退出清理结果', async () => {
    const s = setup(false);
    await s.service.check();
    const cleanup = deferred<void>();
    s.driver.downloadUpdate.mockImplementationOnce(() => cleanup.promise);
    const pending = s.service.download();
    const disposal = s.service.dispose();
    cleanup.reject(Error('C:/private/cannot-remove-partial'));
    await expect(disposal).rejects.toThrow('更新清理失败，请重试退出。');
    await pending;
    expect(s.driver.dispose).toHaveBeenCalledOnce();
  });
  it('便携/开发环境明确不可用，不尝试网络或安装', async () => {
    const emit = vi.fn();
    const service = new UpdateService({
      currentVersion: '0.1.0',
      emit,
      prepareInstall: vi.fn(),
      isInterviewActive: () => false,
    });
    await service.start();
    await service.check();
    await service.download();
    await service.install();
    expect(service.state().phase).toBe('unavailable');
    expect(emit).not.toHaveBeenCalled();
  });
});
