import { afterEach, expect, it, vi } from 'vitest';
import type { UpdateCall, UpdateState } from '../../electron/contracts/updates';
import { recordUpdateLaunch, releaseNotesUrl, saveUpdateNotice } from '../../src/services/updates';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
  };
}

it('first launch establishes a baseline; upgrades remain pending until dismissed, including after restart', () => {
  const saved = storage();
  expect(recordUpdateLaunch(saved, '1.3.2')).toBeNull();
  expect(recordUpdateLaunch(saved, '1.3.2')).toBeNull();
  expect(recordUpdateLaunch(saved, '1.3.3')).toBe('1.3.3');
  expect(recordUpdateLaunch(saved, '1.3.3')).toBe('1.3.3');
  saveUpdateNotice(saved, '1.3.3', false);
  expect(recordUpdateLaunch(saved, '1.3.3')).toBeNull();
  expect(recordUpdateLaunch(saved, '1.4.0')).toBe('1.4.0');
});

it('compares numeric release versions and keeps the newer baseline across downgrades and build metadata', () => {
  const saved = storage();
  recordUpdateLaunch(saved, '1.9.9');
  expect(recordUpdateLaunch(saved, '1.10.0')).toBe('1.10.0');
  saveUpdateNotice(saved, '1.10.0', false);
  expect(recordUpdateLaunch(saved, '1.9.9')).toBeNull();
  expect(recordUpdateLaunch(saved, '1.10.0+rebuild')).toBeNull();
  expect(recordUpdateLaunch(saved, '2.0.0')).toBe('2.0.0');
});

it('does not announce damaged preferences or invalid running versions as successful updates', () => {
  for (const raw of ['{', 'null', '{}', ' '.repeat(257), '{"version":"1.2.0","pending":"yes"}']) {
    const saved = { getItem: () => raw, setItem: vi.fn() };
    expect(recordUpdateLaunch(saved, '1.3.2')).toBeNull();
    expect(saved.setItem).toHaveBeenCalledOnce();
  }
  const saved = storage();
  for (const version of ['invalid', '1.3', '1.4.0-beta', '9007199254740992.0.0']) {
    expect(recordUpdateLaunch(saved, version)).toBeNull();
  }
  expect(saved.setItem).not.toHaveBeenCalled();
});

it('opens the language-specific changelog page without a version anchor', () => {
  expect(releaseNotesUrl('zh-CN')).toBe('https://voxcue.com.cn/changelog/');
  expect(releaseNotesUrl('en')).toBe('https://voxcue.com.cn/en/changelog/');
});

async function connect(saved: ReturnType<typeof storage>, currentVersion: string) {
  vi.resetModules();
  const state: UpdateState = {
    revision: 0, currentVersion, autoDownload: true, phase: 'idle', availableVersion: null,
    progress: null, lastCheckedAt: null, message: null, error: null, interviewActive: false,
  };
  let receive!: (event: UpdateState) => void;
  const unsubscribe = vi.fn();
  const updates = vi.fn(async (_call: UpdateCall) => state);
  vi.stubGlobal('localStorage', saved);
  vi.stubGlobal('window', { desktop: {
    updates,
    onUpdateEvent: (listener: typeof receive) => { receive = listener; return unsubscribe; },
  } });
  const { useUpdates, selectUpdateReminder } = await import('../../src/stores/updates');
  const disconnect = useUpdates.getState().connect();
  await vi.waitFor(() => expect(useUpdates.getState().state).not.toBeNull());
  return {
    useUpdates, disconnect, unsubscribe, updates,
    reminder: () => selectUpdateReminder(useUpdates.getState()),
    send: (patch: Partial<UpdateState>) => receive({ ...state, ...patch }),
  };
}

it('recovers an initial status failure without adding another update subscription', async () => {
  const state: UpdateState = {
    revision: 1, currentVersion: '1.3.2', autoDownload: true, phase: 'idle', availableVersion: null,
    progress: null, lastCheckedAt: null, message: null, error: null, interviewActive: false,
  };
  const updates = vi.fn(async (_call: UpdateCall) => state).mockRejectedValueOnce(Error('synthetic IPC failure'));
  const onUpdateEvent = vi.fn(() => vi.fn());
  vi.stubGlobal('localStorage', storage());
  vi.stubGlobal('window', { desktop: { updates, onUpdateEvent } });
  const { useUpdates } = await import('../../src/stores/updates');
  const disconnect = useUpdates.getState().connect();
  await vi.waitFor(() => expect(useUpdates.getState().error).toBe('无法读取更新状态，请重试。'));
  await useUpdates.getState().run('status');
  expect(useUpdates.getState()).toMatchObject({ state, error: null });
  expect(updates.mock.calls).toEqual([[{ op: 'status' }], [{ op: 'status' }]]);
  expect(onUpdateEvent).toHaveBeenCalledOnce();
  disconnect();
});

it('download and install phases do not announce an update until the newer version actually starts', async () => {
  const saved = storage();
  const before = await connect(saved, '1.3.2');
  before.send({ revision: 1, phase: 'downloaded', availableVersion: '1.3.3', progress: 100 });
  before.send({ revision: 2, phase: 'installing', availableVersion: '1.3.3' });
  expect(before.useUpdates.getState().noticeVersion).toBeNull();
  before.disconnect();
  expect(before.unsubscribe).toHaveBeenCalledOnce();
  before.send({ revision: 3, currentVersion: '1.3.3' });
  expect(recordUpdateLaunch(saved, '1.3.2')).toBeNull();
  const after = await connect(saved, '1.3.3');
  expect(after.useUpdates.getState().noticeVersion).toBe('1.3.3');
  after.send({ revision: -1, currentVersion: '9.0.0' });
  expect(after.useUpdates.getState().state?.currentVersion).toBe('1.3.3');
  after.useUpdates.getState().dismissNotice();
  expect(after.useUpdates.getState().noticeVersion).toBeNull();
  after.disconnect();
  const restarted = await connect(saved, '1.3.3');
  expect(restarted.useUpdates.getState().noticeVersion).toBeNull();
  restarted.disconnect();
});

it('a failed dismissal save keeps the notice actionable and permits a successful retry', async () => {
  const saved = storage();
  recordUpdateLaunch(saved, '1.3.1');
  const { useUpdates, disconnect } = await connect(saved, '1.3.2');
  saved.setItem.mockImplementationOnce(() => { throw Error('storage unavailable'); });
  useUpdates.getState().dismissNotice();
  expect(useUpdates.getState()).toMatchObject({ noticeVersion: '1.3.2', noticeError: '无法保存提示设置，请重试。' });
  useUpdates.getState().dismissNotice();
  expect(useUpdates.getState()).toMatchObject({ noticeVersion: null, noticeError: null });
  expect(recordUpdateLaunch(saved, '1.3.2')).toBeNull();
  disconnect();
});

it('dismisses an offer for the session and still shows the install reminder when that version is ready', async () => {
  const { useUpdates, updates, reminder, send, disconnect } = await connect(storage(), '1.5.5');
  const available = { autoDownload: false, availableVersion: '1.5.6' };
  send({ ...available, revision: 1, phase: 'available' });
  expect(reminder()).toBe('available');
  expect(updates.mock.calls).toEqual([[{ op: 'status' }]]);
  useUpdates.getState().dismissReminder();
  send({ ...available, revision: 2, phase: 'available' });
  expect(reminder()).toBeNull();
  send({ ...available, revision: 3, phase: 'downloaded', progress: 100 });
  expect(reminder()).toBe('downloaded');
  disconnect();
});

it('keeps a dismissal local to one failed install check and ignores late responses', async () => {
  const { useUpdates, updates, reminder, send, disconnect } = await connect(storage(), '1.5.5');
  const ready = { phase: 'downloaded', availableVersion: '1.5.6', progress: 100 } as const;
  const failed = { phase: 'error', retryInstallCheck: true } as const;
  send({ ...ready, revision: 1 });
  send({ ...failed, revision: 2 });
  expect(reminder()).toBe('check');
  useUpdates.getState().dismissReminder();
  send({ revision: 3, retryInstallCheck: true, phase: 'checking' });
  expect(reminder()).toBeNull();
  send({ ...failed, revision: 4 });
  expect(reminder()).toBeNull();
  send({ ...ready, revision: 5 });
  expect(reminder()).toBe('downloaded');
  send({ ...failed, revision: 6 });
  send({ ...ready, revision: 5 });
  expect(reminder()).toBe('check');
  await useUpdates.getState().run('check');
  expect(updates).toHaveBeenLastCalledWith({ op: 'check' });
  expect(reminder()).toBe('check');
  send({ revision: 7, phase: 'checking' });
  expect(reminder()).toBeNull();
  disconnect();
});

it.each(['available', 'downloaded'] as const)(
  'shows the %s reminder again on next launch with the same profile',
  async (phase) => {
    const saved = storage();
    const update = { phase, autoDownload: false, availableVersion: '1.5.6' };
    const first = await connect(saved, '1.5.5');
    first.send({ ...update, revision: 1 });
    expect(first.reminder()).toBe(phase);
    saved.setItem.mockClear();
    first.useUpdates.getState().dismissReminder();
    first.send({ ...update, revision: 2 });
    expect(first.reminder()).toBeNull();
    expect(saved.setItem).not.toHaveBeenCalled();
    first.disconnect();

    const next = await connect(saved, '1.5.5');
    next.send({ ...update, revision: 1 });
    expect(next.reminder()).toBe(phase);
    next.disconnect();

    const latest = await connect(saved, '1.5.6+build');
    latest.send({ ...update, revision: 1 });
    expect(latest.reminder()).toBeNull();
    latest.send({ ...update, availableVersion: '1.5.7', revision: 2 });
    expect(latest.reminder()).toBe(phase);
    latest.disconnect();
  },
);

it('opens a new main-window connection with a fresh reminder even if the store is reused', async () => {
  const { useUpdates, reminder, send, disconnect } = await connect(storage(), '1.5.5');
  send({ revision: 1, autoDownload: false, phase: 'available', availableVersion: '1.5.6' });
  useUpdates.getState().dismissReminder();
  expect(reminder()).toBeNull();
  disconnect();
  const reconnect = useUpdates.getState().connect();
  expect(reminder()).toBe('available');
  reconnect();
});

it('keeps an in-flight automatic download silent if the preference is switched off', async () => {
  const { reminder, send, disconnect } = await connect(storage(), '1.5.5');
  const available = { availableVersion: '1.5.6' };
  send({ ...available, revision: 1, phase: 'available' });
  expect(reminder()).toBeNull();
  send({ ...available, revision: 2, phase: 'downloading', progress: 56 });
  expect(reminder()).toBeNull();
  send({ ...available, revision: 3, autoDownload: false, phase: 'downloading', progress: 80 });
  expect(reminder()).toBeNull();
  send({ ...available, revision: 4, autoDownload: false, phase: 'downloaded', progress: 100 });
  expect(reminder()).toBe('downloaded');
  disconnect();
});

it('retains visible progress after a manual download click and allows retry after cancellation', async () => {
  const { useUpdates, updates, reminder, send, disconnect } = await connect(storage(), '1.5.5');
  const available = { autoDownload: false, availableVersion: '1.5.6' };
  send({ ...available, revision: 1, phase: 'available' });
  let finish!: (state: UpdateState) => void;
  updates.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = useUpdates.getState().run('download');
  expect(updates).toHaveBeenLastCalledWith({ op: 'download' });
  send({ ...available, revision: 2, phase: 'downloading', progress: 70 });
  expect(reminder()).toBe('downloading');
  send({ ...available, revision: 3, phase: 'available' });
  expect(reminder()).toBe('available');
  const cancelled = useUpdates.getState().state!;
  let finishRetry!: (state: UpdateState) => void;
  updates.mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve; }));
  const retry = useUpdates.getState().run('download');
  send({ ...available, revision: 4, phase: 'downloading', progress: 20 });
  finish(cancelled);
  await pending;
  expect(reminder()).toBe('downloading');
  send({ ...available, revision: 5, phase: 'downloaded', progress: 100 });
  finishRetry(useUpdates.getState().state!);
  await retry;
  expect(reminder()).toBe('downloaded');
  expect(useUpdates.getState().manualDownloadVersion).toBeNull();
  disconnect();
});
