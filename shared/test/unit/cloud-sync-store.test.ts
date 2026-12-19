import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { translateUI } from '../../electron/contracts/uiLanguage';
import { useCloudSync, readAccountSyncSaved } from '../../src/stores/cloudSync';
import { useCloudAccount } from '../../src/stores/cloudAccount';
import { exportAccountData } from '../../src/services/accountExport';
import { useKnowledgeIndex } from '../../src/stores/knowledgeIndex';
import { defaultSyncPreferences } from '../../src/services/cloudSync';
import { digestCloudBlob, packCloudItem } from '../../src/services/cloudData';
import { localKnowledge } from '../../src/services/knowledge';
import { profileStorageKey } from '../../src/services/storedValues';
import type {
  CloudSyncCall,
  CloudResource,
  CloudSyncResult,
} from '../../electron/contracts/cloudSync';
import type { KnowledgeCall } from '../../electron/contracts/knowledge';

afterEach(() => vi.unstubAllGlobals());

it('preserves the local migration error for display in the selected language', async () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const saved = new Map([['voxcue-moved-from-device-v1:' + userId, '{}']]);
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { desktop: { cloudSync: vi.fn() } }));
  const disconnect = useCloudSync.getState().connect(userId);
  try {
    await vi.waitFor(() => expect(useCloudSync.getState().error).toBe('本机迁移记录无效，请检查本地资料。'));
    expect(translateUI(useCloudSync.getState().error!, 'en')).toBe('The local migration record is invalid. Check your local data.');
  } finally {
    disconnect();
  }
});

it.each(['sequential', 'concurrent'])('快速配置不同同步分类时保留此前设置，即使传输状态仍在合并发布 (%s)', async (mode) => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const values = new Map<string, string>();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const empty = {
    ok: true as const,
    value: {
      items: [], nextCursor: null,
      storage: {
        currentBytes: { profile: 0, history: 0, knowledgebase: 0 },
        reservedBytes: { profile: 0, history: 0, knowledgebase: 0 },
        storedBytes: { profile: 0, history: 0, knowledgebase: 0 },
        capacityBytes: 100000000, knowledgeCapacityBytes: 100000000,
      },
    },
  };
  let release: ((result: CloudSyncResult) => void) | undefined;
  const cloudSync = vi.fn(async (call: CloudSyncCall): Promise<CloudSyncResult> => {
    if (call.action === 'cancel') return { ok: true, value: { cancelled: true } };
    if (!release) return new Promise((resolve) => { release = resolve; });
    return empty;
  });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { desktop: { cloudSync } }));
  // Keep IndexedDB's real immediate tasks; hold only the 16ms view coalescing clock.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const disconnect = useCloudSync.getState().connect(userId);
  try {
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const operations: Promise<void>[] = [];
    for (const kind of ['profile', 'history', 'knowledgebase'] as const) {
      const operation = useCloudSync.getState().configure(kind, true);
      if (mode === 'sequential') await operation;
      else operations.push(operation);
    }
    await Promise.all(operations);
    expect(useCloudSync.getState().preferences.enabled).toEqual({
      profile: true, history: true, knowledgebase: true,
    });
    expect((await readAccountSyncSaved(userId)).preferences.enabled).toEqual({
      profile: true, history: true, knowledgebase: true,
    });
    await vi.advanceTimersByTimeAsync(16);
    expect(useCloudSync.getState().preferences.enabled).toEqual({
      profile: true, history: true, knowledgebase: true,
    });
    release!(empty);
    await useCloudSync.getState().refresh();
    expect(useCloudSync.getState().preferences.enabled).toEqual({
      profile: true, history: true, knowledgebase: true,
    });
  } finally {
    release?.(empty);
    await useCloudSync.getState().suspend();
    disconnect();
    vi.useRealTimers();
  }
});

it('keeps a failed opt-out across export shutdown and reconnect, isolated to the original account', async () => {
  const previous = useCloudAccount.getState();
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const values = new Map<string, string>();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  });
  const bytes = { profile: 0, history: 0, knowledgebase: 0 };
  const cloudSync = vi.fn(async (call: CloudSyncCall): Promise<CloudSyncResult> => {
    if (call.action === 'cancel') return { ok: true, value: { cancelled: true } };
    if (call.action !== 'list') throw Error('Unexpected transfer');
    return { ok: true, value: { items: [], nextCursor: null, storage: {
      currentBytes: bytes, reservedBytes: bytes, storedBytes: bytes,
      capacityBytes: 100000000, knowledgeCapacityBytes: 100000000,
    } } };
  });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { desktop: { cloudSync } }));
  const store = useCloudSync.getState;
  let disconnect: (() => void) | undefined;
  const connect = async (user: string) => {
    disconnect?.();
    values.set('voxcue-sync-owner', user);
    disconnect = store().connect(user);
    await vi.waitFor(() => expect(store().ready).toBe(true));
  };
  const put = IDBObjectStore.prototype.put;
  let full = false;
  const writer = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
    const result = put.apply(this, args);
    if (full && this.name === 'accounts') this.transaction.abort();
    return result;
  });
  try {
    for (const user of [second, first]) {
      await connect(user);
      await store().configure('profile', true);
      await store().refresh();
    }
    full = true;
    await store().configure('profile', false);
    expect(store().error).toContain('同步设置未保存');
    expect((await readAccountSyncSaved(first)).preferences.enabled.profile).toBe(true);
    await expect(exportAccountData()).rejects.toThrow('请在桌面应用中导出资料');
    await connect(second);
    expect(store().preferences.enabled.profile).toBe(true);
    await store().suspend();
    values.set(profileStorageKey, JSON.stringify({ name: 'Private', jobDescription: '', background: '' }));
    await connect(first);
    await vi.waitFor(() => expect(store().error).toContain('同步设置未保存'));
    expect(store().preferences.enabled.profile).toBe(false);
    full = false;
    await store().refresh();
    expect(store().error).toBeUndefined();
    expect((await readAccountSyncSaved(first)).preferences.enabled.profile).toBe(false);
    expect(cloudSync.mock.calls.every(([call]) => ['list', 'cancel'].includes(call.action))).toBe(true);
  } finally {
    writer.mockRestore();
    disconnect?.();
    useCloudAccount.setState(previous);
  }
});

it('suspending before local sync settings load prevents a late worker from starting', async () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'voxcue-sync-owner' ? userId : null });
  const cloudSync = vi.fn();
  vi.stubGlobal('window', Object.assign(new EventTarget(), { desktop: { cloudSync } }));
  const disconnect = useCloudSync.getState().connect(userId);
  try {
    await useCloudSync.getState().suspend();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(cloudSync).not.toHaveBeenCalled();
    expect(useCloudSync.getState().busy).toBe(false);
  } finally {
    disconnect();
  }
});

it('a settings-load failure after suspension cannot replace the current notice or readiness', async () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const request = {} as IDBOpenDBRequest;
  vi.stubGlobal('indexedDB', { open: () => request });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { desktop: { cloudSync: vi.fn() } }));
  const disconnect = useCloudSync.getState().connect(userId);
  try {
    await useCloudSync.getState().suspend();
    useCloudSync.setState({ error: 'current notice', ready: false });
    request.onerror!.call(request, new Event('error'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useCloudSync.getState()).toMatchObject({
      error: 'current notice',
      ready: false,
      busy: false,
    });
    expect(window.desktop!.cloudSync).not.toHaveBeenCalled();
  } finally {
    disconnect();
  }
});

it.each([
  { action: 'logout', failure: 'cancel' }, { action: 'logout', failure: 'account' },
  { action: 'delete', failure: 'cancel' }, { action: 'delete', failure: 'account' },
  { action: 'export', failure: 'cancel' },
] as const)('$action rejected at $failure allows a fresh sync worker for the same account', async ({ action, failure }) => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const previous = useCloudAccount.getState();
  const user = { id: userId, email: 'synthetic@example.test', createdAt: 1 };
  useCloudAccount.setState({ state: { user, configured: true, verified: true } });
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'voxcue-sync-owner' ? userId : null });
  const generations = new Set<string | undefined>();
  const cloudSync = vi.fn(async (call: CloudSyncCall): Promise<CloudSyncResult> => {
    if (call.action === 'cancel') {
      if (failure === 'cancel') throw Error('synthetic IPC failure');
      return { ok: true, value: { cancelled: true } };
    }
    generations.add(call.syncId);
    return { ok: false, status: 0, error: 'offline' };
  });
  const cloudAccount = vi.fn().mockRejectedValue(Error('synthetic IPC failure'));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { desktop: { cloudSync, cloudAccount } }));
  let disconnect = useCloudSync.getState().connect(userId);
  const unsubscribe = useCloudAccount.subscribe((next, prev) => {
    if (next.revision !== prev.revision && next.state.user?.id === userId) {
      disconnect();
      disconnect = useCloudSync.getState().connect(userId);
    }
  });
  try {
    await vi.waitFor(() => expect(generations.size).toBe(1));
    const operation = action === 'export' ? exportAccountData()
      : useCloudAccount.getState().call(action === 'delete' ? { action, password: 'synthetic', confirm: 'DELETE' } : { action });
    await expect(operation).rejects.toThrow('synthetic IPC failure');
    expect(cloudAccount).toHaveBeenCalledTimes(failure === 'cancel' ? 0 : 1);
    expect(useCloudAccount.getState().state.user).toEqual(user);
    await vi.waitFor(() => expect(generations.size).toBe(2));
    const count = cloudSync.mock.calls.length;
    await useCloudSync.getState().refresh();
    expect(cloudSync.mock.calls.length).toBeGreaterThan(count);
  } finally {
    unsubscribe();
    disconnect();
    useCloudAccount.setState(previous);
  }
});

it('logout cancels its active sync generation before clearing the account and does not publish a late busy view', async () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'voxcue-sync-owner' ? userId : null });
  let release: ((result: CloudSyncResult) => void) | undefined;
  let activeSyncId: string | undefined;
  let retired = false;
  const cloudSync = vi.fn(async (call: CloudSyncCall): Promise<CloudSyncResult> => {
    if (call.action === 'cancel') {
      expect(call.userId).toBe(userId);
      expect(call.syncId).toBe(activeSyncId);
      release!({ ok: false, status: 0, error: 'synthetic cancellation' });
      retired = true;
      return { ok: true, value: { cancelled: true } };
    }
    expect(call.action).toBe('list');
    activeSyncId = call.syncId;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const cloudAccount = vi.fn(async () => {
    expect(retired).toBe(true);
    return { ok: true, state: { configured: true, verified: false, user: null } };
  });
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), { desktop: { cloudSync, cloudAccount } }),
  );
  const disconnect = useCloudSync.getState().connect(userId);
  try {
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(useCloudSync.getState().submitResolutions('another-account', [
      { key: 'profile:main', side: 'cloud', version: 'old-choice' },
    ])).toBe(false);
    expect((await useCloudAccount.getState().call({ action: 'logout' })).ok).toBe(true);
    expect(cloudAccount).toHaveBeenCalledTimes(1);
    expect(useCloudSync.getState().busy).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(useCloudSync.getState().busy).toBe(false);
    expect(cloudSync.mock.calls.map(([call]) => call.action)).toEqual(['list', 'cancel']);
  } finally {
    disconnect();
  }
});

it.each([
  { fails: false, count: 2 }, { fails: true, count: 2 }, { fails: false, count: 100 },
  { fails: false, count: 11, reconnect: 'same' }, { fails: false, count: 11, reconnect: 'other' },
  { fails: false, count: 1, reconnect: 'commit' }, { fails: false, count: 1, reconnect: 'rollback' },
])('restores and indexes $count cloud documents, failure=$fails, reconnect=$reconnect', async ({ fails, count, reconnect }) => {
    const userId = crypto.randomUUID();
    const values = new Map([['voxcue-sync-owner', userId]]);
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    const names = Array.from({ length: count }, (_, i) => 'doc-' + String(i).padStart(3, '0'));
    const blobs = new Map([
      [
        'base:base',
        packCloudItem('base:base', JSON.stringify({ id: 'base', name: 'Synthetic', createdAt: 1 })),
      ],
      ...names.map(
        (id) =>
          [
            'file:' + id,
            packCloudItem('file:' + id, 'content', {
              id,
              baseId: 'base',
              name: id + '.txt',
              size: 7,
              type: 'text/plain',
              createdAt: 1,
            }),
          ] as const,
      ),
      [
        'resume:main',
        packCloudItem('resume:main', 'content', {
          id: 'resume',
          baseId: 'personal-resume',
          name: 'resume.txt',
          size: 7,
          type: 'text/plain',
          createdAt: 1,
        }),
      ],
    ]);
    const remote: CloudResource[] = await Promise.all(
      [...blobs].map(async ([name, blob]) => ({
        id: crypto.randomUUID(),
        name,
        kind: name.startsWith('resume:') ? 'profile' : 'knowledgebase',
        revision: 1,
        headVersion: crypto.randomUUID(),
        bytes: blob.size,
        sha256: await digestCloudBlob(blob),
        createdAt: 1,
      })),
    );
    let release!: () => void;
    const indexing = new Promise<void>((resolve) => {
      release = resolve;
    });
    let suspended: Promise<void> | undefined;
    const knowledge = vi.fn(async (call: KnowledgeCall) => {
      if (reconnect === 'rollback' && call.op === 'invalidate')
        suspended = useCloudSync.getState().suspend();
      if (call.op === 'import') {
        // Every import must see a committed original, including background restores.
        const saved = (await localKnowledge.listDocuments(call.baseId)).find(
          (doc) => doc.id === call.documentId,
        );
        expect(await saved!.blob.text()).toBe('content');
        await indexing;
        return fails
          ? { ok: false, error: 'synthetic index failure' }
          : { ok: true, value: undefined };
      }
      return { ok: true, value: { documents: [], tasks: [], modelReady: true } };
    });
    // On the large restore the indexer is faster than the network. Each original
    // crosses an event-loop turn before the next one can enter the queue.
    if (count === 100) release();
    const counts = { profile: 0, history: 0, knowledgebase: 0 };
    let unblock: (() => void) | undefined;
    const cloudSync = vi.fn(async (call: CloudSyncCall) => {
      if (call.action === 'cancel') {
        unblock?.();
        return { ok: true, value: { cancelled: true } };
      }
      if (reconnect === 'rollback' && suspended) return { ok: false, status: 0, error: 'offline' };
      if (call.action === 'list') {
        if ((reconnect === 'same' || reconnect === 'other') && !unblock && names.every(id => useKnowledgeIndex.getState().requests[id]))
          await new Promise<void>(resolve => { unblock = resolve; });
        const offset = call.cursor ? remote.findIndex(entry => entry.id === call.cursor) + 1 : 0;
        const page = remote.slice(offset, offset + 50);
        return {
          ok: true,
          value: {
            items: page,
            nextCursor: offset + page.length < remote.length ? page.at(-1)!.id : null,
            storage: {
              currentBytes: counts,
              reservedBytes: counts,
              storedBytes: counts,
              capacityBytes: 100000000,
              knowledgeCapacityBytes: 100000000,
            },
          },
        };
      }
      const item = remote.find((resource) => resource.id === call.id)!;
      const blob = blobs.get(item.name)!;
      if (call.action === 'manifest')
        return {
          ok: true,
          value: {
            bytes: blob.size,
            sha256: item.sha256,
            chunkBytes: 1048576,
            parts: [{ index: 0, bytes: blob.size, sha256: item.sha256 }],
          },
        };
      if (call.action === 'read') {
        if (count === 100) await new Promise(resolve => setTimeout(resolve, 1));
        return { ok: true, value: new Uint8Array(await blob.arrayBuffer()) };
      }
      throw Error('Unexpected cloud write: ' + call.action);
    });
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), { desktop: { cloudSync, knowledge } }),
    );
    const preferences = defaultSyncPreferences();
    preferences.enabled.profile = preferences.enabled.knowledgebase = true;
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('voxcue-cloud-sync', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('accounts');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('accounts', 'readwrite');
        tx.objectStore('accounts').put({ preferences, baselines: {} }, userId);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
      };
    });
    useKnowledgeIndex.setState({ state: null, tasks: {}, requests: {}, error: null });
    const put = IDBObjectStore.prototype.put;
    const writer = reconnect === 'commit' && vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args) {
      const write = put.apply(this, args);
      // The first original committed, but the worker has not enqueued it yet.
      if (this.name === 'documents' && args[0].id === names[0] && !suspended)
        this.transaction.addEventListener('complete', () => { suspended = useCloudSync.getState().suspend(); });
      return write;
    });
    let disconnect = useCloudSync.getState().connect(userId);
    try {
      if (reconnect) {
        if (reconnect === 'rollback') {
          // A remote replacement invalidates the old index before writing the new original.
          release();
          await vi.waitFor(() => {
            expect(useCloudSync.getState().marks['base:base']?.status).toBe('synced');
            expect(useCloudSync.getState().busy).toBe(false);
            expect(useKnowledgeIndex.getState().requests).toEqual({});
          });
          knowledge.mockClear();
          const id = names[0], row = remote.find(item => item.name === 'file:' + id)!;
          const newer = packCloudItem(row.name, 'updated', {
            id, baseId: 'base', name: id + '.txt', size: 7, type: 'text/plain', createdAt: 1,
          });
          blobs.set(row.name, newer);
          Object.assign(row, { sha256: await digestCloudBlob(newer), headVersion: crypto.randomUUID(), revision: 2 });
          await useCloudSync.getState().refresh();
          expect(suspended).toBeDefined();
          await suspended;
          expect(await (await localKnowledge.listDocuments('base'))[0].blob.text()).toBe('content');
        } else if (reconnect === 'commit') {
          await vi.waitFor(() => expect(suspended).toBeDefined());
          await suspended;
          expect((await localKnowledge.listDocuments('base')).map(doc => doc.id)).toEqual(names);
        } else {
          await vi.waitFor(() => expect(unblock).toBeTypeOf('function'));
          await useCloudSync.getState().suspend();
        }
        disconnect();
        expect(names.some(id => useKnowledgeIndex.getState().requests[id])).toBe(false);
        const next = reconnect === 'other' ? '22222222-2222-4222-8222-222222222222' : userId;
        values.set('voxcue-sync-owner', next);
        disconnect = useCloudSync.getState().connect(next);
        await vi.waitFor(() => expect(useCloudSync.getState()).toMatchObject({ ready: true, busy: false }));
        if (reconnect === 'rollback') {
          await vi.waitFor(() => expect(knowledge.mock.calls.some(([call]) =>
            call.op === 'import' && call.documentId === names[0])).toBe(true));
          return;
        }
        if (reconnect === 'other') {
          release();
          await vi.waitFor(() => expect(useKnowledgeIndex.getState().requests).toEqual({}));
          expect(knowledge.mock.calls.some(([call]) => call.op === 'import' && call.baseId === 'base')).toBe(false);
          return;
        }
      }
      await vi.waitFor(() => {
        expect(useCloudSync.getState().marks['base:base']?.status).toBe('synced');
        expect(useCloudSync.getState().busy).toBe(false);
        if (count === 2) {
          expect(knowledge.mock.calls.filter(([call]) => call.op === 'import')).toHaveLength(1);
          expect(Object.keys(useKnowledgeIndex.getState().requests).sort()).toEqual([...names, 'resume']);
        }
      }, { timeout: 5000 });
      release();
      await vi.waitFor(() => expect(useKnowledgeIndex.getState().requests).toEqual({}), { timeout: 5000 });
      expect(knowledge.mock.calls.filter(([call]) => call.op === 'import')).toHaveLength(count + 1);
      const batches = knowledge.mock.calls.map(([call]) => call).filter(call => call.op === 'begin-index-batch');
      const batchedNames = count === 1 ? [] : names;
      expect(batches).toHaveLength(Math.ceil(batchedNames.length / 20));
      expect(batches.every(call => call.baseId === 'base' && call.documentIds.length <= 20)).toBe(true);
      expect(batches.flatMap(call => call.documentIds).sort()).toEqual(batchedNames);
      if (!fails) expect(knowledge.mock.calls.map(([call]) => call)
        .filter(call => call.op === 'finish-index-batch' && call.commit)).toHaveLength(batches.length);
      expect((await localKnowledge.listDocuments('base')).length).toBe(count);
      expect(useCloudSync.getState().marks['base:base'].status).toBe('synced');
      if (fails) {
        await useKnowledgeIndex.getState().reconcile('base');
        expect(knowledge.mock.calls.filter(([call]) => call.op === 'import')).toHaveLength(3);
      }
      expect(
        cloudSync.mock.calls.every(([call]) => ['list', 'manifest', 'read'].includes(call.action) ||
          (!!reconnect && call.action === 'cancel')),
      ).toBe(true);
    } finally {
      if (writer) writer.mockRestore();
      release();
      await useCloudSync.getState().suspend();
      disconnect();
      await vi.waitFor(() => expect(useKnowledgeIndex.getState().requests).toEqual({}));
    }
  });

for (const action of ['pause', 'remove'] as const)
  for (const reconnect of [false, true])
    for (const unauthorized of [false, true])
      it(`${action} 的旧响应在${reconnect ? '切换账号' : '断开'}后不回填错误或触发新账号过期 (${unauthorized ? '401' : 'success'})`, async () => {
        const firstUser = '11111111-1111-4111-8111-111111111111';
        const nextUser = '22222222-2222-4222-8222-222222222222';
        const values = new Map([['voxcue-sync-owner', firstUser]]);
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('localStorage', {
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => values.set(key, value),
        });
        const counts = { profile: 0, history: 0, knowledgebase: 0 };
        const listed: CloudSyncResult = {
          ok: true,
          value: {
            items: [],
            nextCursor: null,
            storage: {
              currentBytes: counts,
              reservedBytes: counts,
              storedBytes: counts,
              capacityBytes: 100000000,
              knowledgeCapacityBytes: 100000000,
            },
          },
        };
        let hold = false;
        let release: (() => void) | undefined;
        const cloudSync = vi.fn(async (call: CloudSyncCall): Promise<CloudSyncResult> => {
          if (call.action === 'cancel') return { ok: true, value: { cancelled: true } };
          expect(call.action).toBe('list');
          if (hold && call.userId === firstUser) {
            hold = false;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            if (unauthorized) return { ok: false, status: 401, error: 'old account expired' };
          }
          return listed;
        });
        const view = Object.assign(new EventTarget(), { desktop: { cloudSync } });
        const expired = vi.fn();
        view.addEventListener('voxcue-cloud-expired', expired);
        vi.stubGlobal('window', view);
        let disconnect = useCloudSync.getState().connect(firstUser);
        const settled = () =>
          vi.waitFor(() => {
            expect(useCloudSync.getState().ready).toBe(true);
            expect(useCloudSync.getState().busy).toBe(false);
          });
        const control = () =>
          action === 'pause'
            ? useCloudSync.getState().pause('base:synthetic')
            : useCloudSync.getState().remove('base:synthetic', 'reviewed');
        let pending: ReturnType<typeof control> | undefined;
        try {
          await settled();
          hold = true;
          pending = control();
          await vi.waitFor(() => expect(release).toBeTypeOf('function'));
          disconnect();
          if (reconnect) {
            values.set('voxcue-sync-owner', nextUser);
            disconnect = useCloudSync.getState().connect(nextUser);
            await settled();
          }
          useCloudSync.setState({ error: 'current account notice' });
          release!();
          await pending;
          expect(useCloudSync.getState().error).toBe('current account notice');
          expect(expired).not.toHaveBeenCalled();
          if (reconnect) {
            cloudSync.mockRejectedValueOnce(Error('current control failure'));
            await control();
            expect(useCloudSync.getState().error).toBe('current control failure');
          }
        } finally {
          release?.();
          await pending;
          await useCloudSync.getState().suspend();
          disconnect();
        }
      });
