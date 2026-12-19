import { expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { exportAccountData } from '../../src/services/accountExport';
import { recordMovedCloudItems } from '../../src/services/migrationSyncProtection';
import { packCloudItem, digestCloudBlob } from '../../src/services/cloudData';
import { historyRepository } from '../../src/services/history';
import { useCloudAccount } from '../../src/stores/cloudAccount';
import { useGeneralSettings } from '../../src/stores/generalSettings';
import { registerCloudShutdown } from '../../src/services/cloudLifecycle';
import type { AccountExportCall } from '../../electron/contracts/accountData';
import type { CloudSyncCall } from '../../electron/contracts/cloudSync';

it('keeps the original export and its sync revision when another panel requests an export mid-write', async () => {
  const initial = useCloudAccount.getState();
  const calls: string[] = [];
  const suspend = vi.fn(async () => {});
  const unregister = registerCloudShutdown(suspend);
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('window', { desktop: {
    accountData: async (call: AccountExportCall) => {
      calls.push(call.action);
      if (call.action === 'file') await held;
      return { ok: true, token: 'fixture', saved: true };
    },
  } });
  useCloudAccount.setState({ state: { ...initial.state, user: null, localMode: true } });
  try {
    const first = exportAccountData();
    await vi.waitFor(() => expect(calls).toContain('file'));
    expect(useCloudAccount.getState().exportStatus).toBe('busy');
    await expect(exportAccountData()).rejects.toThrow('已有资料正在导出');
    expect(suspend).toHaveBeenCalledTimes(1);
    expect(useCloudAccount.getState().revision).toBe(initial.revision);
    release();
    await expect(first).resolves.toBe(true);
    expect(calls.filter(action => action === 'begin')).toHaveLength(1);
    expect(calls).not.toContain('cancel');
    expect(calls.at(-1)).toBe('finish');
    expect(useCloudAccount.getState().exportStatus).toBe('saved');
    expect(useCloudAccount.getState().revision).toBe(initial.revision + 1);
  } finally {
    release();
    unregister();
    useCloudAccount.setState(initial, true);
    vi.unstubAllGlobals();
  }
});

it('does not start an export or restart a new account when the owner changes during shutdown', async () => {
  const previous = useCloudAccount.getState();
  const accountData = vi.fn();
  vi.stubGlobal('window', { desktop: { accountData } });
  const user = { id: crypto.randomUUID(), email: 'fixture@example.test', createdAt: 1 };
  const state = { configured: true, verified: true, user };
  useCloudAccount.setState({ state });
  const unregister = registerCloudShutdown(async () => {
    useCloudAccount.setState({ state: { ...state, user: { ...user, id: crypto.randomUUID() } } });
  });
  try {
    await expect(exportAccountData()).rejects.toThrow('账号已变化');
    expect(accountData).not.toHaveBeenCalled();
    expect(useCloudAccount.getState().revision).toBe(previous.revision);
    expect(useCloudAccount.getState().exportStatus).toBeUndefined();
  } finally {
    unregister();
    useCloudAccount.setState(previous, true);
    vi.unstubAllGlobals();
  }
});

it.each(['en', 'zh-CN'] as const)('exports a moved interview in %s from its verified cloud head without restoring its source account', async language => {
  const userId = crypto.randomUUID(), key = 'record:synthetic';
  const storage = new Map<string, string>();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, v: string) => storage.set(key, v), removeItem: (key: string) => storage.delete(key) });
  const before = useCloudAccount.getState();
  const previousLanguage = useGeneralSettings.getState().language;
  try {
    useGeneralSettings.setState({ language });
    useCloudAccount.setState({ state: { user: { id: userId, email: 'fixture@example.test', createdAt: 1 }, configured: true, verified: true } });
    recordMovedCloudItems(userId, [key], []);
    const blob = packCloudItem(key, JSON.stringify({
      id: 'synthetic', title: 'Saved cloud interview', startedAt: 1, endedAt: 2,
      status: 'ended', transcripts: [
        { id: 'shared', source: 'microphone', inputMode: 'transcription', time: '0:01', final: true, text: '共享麦克风' },
        { id: 'local', source: 'microphone', inputMode: 'remote', time: '0:02', final: false, text: '未确认片段' },
        { id: 'gap', source: 'system', time: '0:03', final: true, reason: 'discontinuity', text: '中断半句' },
      ], answers: [], mock: false,
    }));
    const hash = await digestCloudBlob(blob);
    const resource = { id: crypto.randomUUID(), name: key, kind: 'history', headVersion: crypto.randomUUID(),
      bytes: blob.size, sha256: hash, revision: 1, createdAt: 1 };
    const files: AccountExportCall[] = [];
    let corrupt = false;
    vi.stubGlobal('window', { desktop: {
      accountData: async (call: AccountExportCall) => {
        files.push(call);
        return { ok: true, token: 'fixture', saved: true };
      },
      cloudSync: async (call: CloudSyncCall) => {
        expect(call.userId).toBe(userId);
        switch (call.action) {
          case 'list': return { ok: true, value: { items: [resource], nextCursor: null } };
          case 'manifest': return { ok: true, value: { bytes: blob.size, sha256: hash, chunkBytes: 1048576,
            parts: [{ index: 0, bytes: blob.size, sha256: hash }] } };
          case 'read': return { ok: true, value: corrupt ? new Uint8Array(blob.size) : new Uint8Array(await blob.arrayBuffer()) };
          default: throw Error('unexpected cloud mutation');
        }
      },
    } });
    expect(await exportAccountData()).toBe(true);
    expect(files).toContainEqual(expect.objectContaining({ kind: 'record', name: '1-Saved cloud interview.txt' }));
    const chunk = files[files.findIndex(call => call.action === 'file' && call.kind === 'record') + 1];
    const text = chunk.action === 'chunk' ? new TextDecoder().decode(chunk.bytes) : '';
    expect(text).toContain(language === 'en' ? 'Microphone\r\n共享麦克风' : '麦克风\r\n共享麦克风');
    expect(text).toContain(language === 'en' ? 'Me (incomplete)\r\n未确认片段' : '我（未完成）\r\n未确认片段');
    expect(text).toContain(language === 'en' ? 'Interviewer (audio interrupted, may be incomplete)\r\n中断半句' : '面试官（音频间断，可能不完整）\r\n中断半句');
    expect(await historyRepository.list()).toEqual([]);
    corrupt = true;
    files.length = 0;
    await expect(exportAccountData()).rejects.toThrow('校验失败');
    expect(files.at(-1)?.action).toBe('cancel');
  } finally {
    useGeneralSettings.setState({ language: previousLanguage });
    useCloudAccount.setState(before, true);
    vi.unstubAllGlobals();
  }
});
