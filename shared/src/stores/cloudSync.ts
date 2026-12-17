import { create } from 'zustand';
import type { SyncKind } from '../../electron/contracts/cloudSync';
import { syncKinds } from '../../electron/contracts/cloudSync';
import {
  CloudSyncEngine,
  defaultSyncPreferences,
  readSyncSaved,
  type SyncSaved,
  type SyncChoice,
  type SyncView,
} from '../services/cloudSync';
import { applyCloudItem, localCloudItem, localCloudItems, removeLocalSyncItem } from '../services/cloudData';
import { movedCloudItems } from '../services/migrationSyncProtection';
import { userError } from '../services/errors';
import { registerCloudShutdown } from '../services/cloudLifecycle';
import { recoverLocalHistoryImages } from '../services/history';
import { deferHistoryImageCleanup } from '../services/historyImageRemoval';
import { profileStorageKey } from '../services/storedValues';
import { removeSyncedLibraryOriginals } from '../services/knowledge';
import { useKnowledgeIndex } from './knowledgeIndex';

interface SyncStore extends SyncView {
  ready: boolean;
  suspend(): Promise<void>;
  connect(userId: string): () => void;
  configure(kind: SyncKind, enabled: boolean): Promise<void>;
  refresh(): Promise<void>;
  refreshStorage(): Promise<void>;
  remove(key: string): Promise<boolean>;
  pause(key: string): Promise<void>;
  resume(key: string): Promise<void>;
  submitResolutions(owner: string, choices: readonly SyncChoice[]): boolean;
}
async function syncDatabase<T>(userId: string, value?: SyncSaved): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('voxcue-cloud-sync', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('accounts');
    request.onsuccess = () => resolve(request.result);
    request.onerror = request.onblocked = () => reject(Error('无法打开同步状态存储。'));
  });
  return new Promise((resolve, reject) => {
    const tx = db.transaction('accounts', value ? 'readwrite' : 'readonly');
    const request = value
      ? tx.objectStore('accounts').put(value, userId)
      : tx.objectStore('accounts').get(userId);
    tx.oncomplete = () => {
      db.close();
      resolve(request.result as T);
    };
    tx.onabort = tx.onerror = () => {
      db.close();
      reject(Error('同步状态保存失败，请检查本地空间。'));
    };
  });
}
export async function readAccountSyncSaved(userId: string) {
  return readSyncSaved(await syncDatabase(userId));
}
let engine: CloudSyncEngine | undefined;
let generation = 0;
let activeUserId: string | undefined;
let activeSyncId: string | undefined;
let suspendConnection: (() => void) | undefined;
async function stopEngine() {
  const stopped = engine;
  const userId = activeUserId;
  const syncId = activeSyncId;
  suspendConnection?.();
  stopped?.stop();
  if (stopped && userId && syncId && window.desktop?.cloudSync) {
    const result = await window.desktop.cloudSync({ action: 'cancel', userId, syncId });
    if (!result.ok && result.status !== 401) throw Error(result.error);
  }
  await stopped?.idle();
}
export const useCloudSync = create<SyncStore>((set, get) => {
  async function perform(work: () => Promise<void>) {
    const epoch = generation;
    try {
      await work();
    } catch (error) {
      if (epoch === generation)
        set({ error: error instanceof Error ? error.message : '同步操作失败。' });
    }
  }
  return {
    preferences: defaultSyncPreferences(),
    marks: {},
    busy: false,
    ready: false,
    async suspend() {
      const stopped = engine;
      await stopEngine();
      if (engine === stopped) set({ busy: false });
    },
    connect(userId) {
      const retired = stopEngine().catch(() => {});
      const epoch = ++generation;
      engine = undefined;
      activeUserId = userId;
      const syncId = (activeSyncId = crypto.randomUUID());
      let suspended = false;
      const restoredIndexes = useKnowledgeIndex.getState().restoreBatch();
      let releaseHistoryImages: (() => void) | undefined;
      let viewTimer: ReturnType<typeof setTimeout> | undefined;
      let pendingView: SyncView | undefined;
      suspendConnection = () => {
        suspended = true;
        restoredIndexes.flush(true);
        releaseHistoryImages?.();
        releaseHistoryImages = undefined;
        clearTimeout(viewTimer);
        viewTimer = undefined;
        pendingView = undefined;
      };
      const publishView = () => {
        viewTimer = undefined;
        if (epoch === generation && pendingView) set({ ...pendingView, ready: true });
        pendingView = undefined;
      };
      const unregister = registerCloudShutdown(() => get().suspend());
      set({
        preferences: defaultSyncPreferences(),
        marks: {},
        busy: false,
        ready: false,
        storage: undefined,
        error: undefined,
      });
      let debounce: ReturnType<typeof setTimeout>;
      const changed = (event: Event) => {
        const change = (event as CustomEvent).detail;
        if (!change || !syncKinds.includes(change.kind) || !Array.isArray(change.keys)) return;
        engine?.dirty(change.kind, change.keys);
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          void engine?.request();
        }, 750);
      };
      const poll = setInterval(() => {
        void engine?.request();
      }, 60_000);
      const online = () => {
        void engine?.request(true);
      };
      const unsubscribeAvailable = window.desktop?.onCloudSyncAvailable?.(() => {
        if (epoch !== generation || suspended || !engine) return;
        // The interview window saves its final record in a separate renderer.
        engine.dirty('history', []);
        void engine.request();
      });
      window.addEventListener('voxcue-local-change', changed);
      window.addEventListener('online', online);
      void syncDatabase(userId)
        .then(async (saved) => {
          await retired;
          if (epoch !== generation || suspended) return;
          const normalized = readSyncSaved(saved);
          const checkOwner = () => {
            if (localStorage.getItem('voxcue-sync-owner') !== userId)
              throw Error('本机资料绑定的账号与当前账号不同，请切回原账号。');
          };
          const recoverIndex = (baseId: string) => {
            if (epoch === generation && !suspended && localStorage.getItem('voxcue-sync-owner') === userId)
              void useKnowledgeIndex.getState().reconcile(baseId);
          };
          engine = new CloudSyncEngine({
            userId,
            saved: normalized,
            moved: movedCloudItems(userId),
            request: async (call) => {
              const result = await window.desktop!.cloudSync({ ...call, syncId });
              if (!suspended && epoch === generation && !result.ok && result.status === 401)
                window.dispatchEvent(new Event('voxcue-cloud-expired'));
              return result;
            },
            list: (kind) => {
              checkOwner();
              return localCloudItems(kind);
            },
            get: (kind, key) => {
              checkOwner();
              return localCloudItem(kind, key);
            },
            profileVersion: () => {
              checkOwner();
              return localStorage.getItem(profileStorageKey);
            },
            removeLocal: (key, hash, guard, root) => {
              if (key.startsWith('record:')) releaseHistoryImages ??= deferHistoryImageCleanup();
              return removeLocalSyncItem(key, hash, () => { guard(); checkOwner(); }, root, recoverIndex);
            },
            removeLocalLibrary: async (root, revisions, keys, recheckCloud, guard) => {
              const check = () => { guard(); checkOwner(); };
              try {
                await removeSyncedLibraryOriginals(root, revisions, keys, recheckCloud, check);
              } catch (error) {
                recoverIndex(root.slice(5));
                throw error;
              }
              check();
              window.dispatchEvent(new CustomEvent('voxcue-sync-applied', { detail: 'base' }));
            },
            apply: async (key, blob, hash, guard, readMissingImage, root, reviewedImageOwners) => {
              const check = () => { guard(); checkOwner(); };
              check();
              if (hash && key.startsWith('record:'))
                releaseHistoryImages ??= deferHistoryImageCleanup();
              const document = await applyCloudItem(key, blob, hash, userId, check, readMissingImage, root, reviewedImageOwners, recoverIndex);
              check();
              if (document) restoredIndexes.add(document);
            },
            persist: (value) => syncDatabase<void>(userId, value),
            emit: (view) => {
              if (epoch !== generation || suspended) return;
              if (!view.busy) restoredIndexes.flush();
              pendingView = view;
              // Stream intermediate states at most once per frame, but always
              // publish control changes and completed views before the operation resolves.
              const preferences = get().preferences;
              const preferencesChanged =
                preferences.knowledgeLimitBytes !== view.preferences.knowledgeLimitBytes ||
                syncKinds.some(
                  (kind) => preferences.enabled[kind] !== view.preferences.enabled[kind],
                );
              if (!view.busy || preferencesChanged) {
                clearTimeout(viewTimer);
                publishView();
              } else viewTimer ??= setTimeout(publishView, 16);
              // Other records in the same download can still take ownership of a removed image.
              if (!view.busy && releaseHistoryImages) {
                releaseHistoryImages();
                releaseHistoryImages = undefined;
                void perform(() => recoverLocalHistoryImages(checkOwner));
              }
            },
          });
          set({ preferences: normalized.preferences, ready: true });
          void engine.request();
        })
        .catch((error) => {
          if (epoch === generation && !suspended) set({ error: userError(error, '同步操作失败。'), ready: false });
        });
      return () => {
        unsubscribeAvailable?.();
        unregister();
        if (epoch === generation) {
          void stopEngine().catch(() => {});
          ++generation;
          engine = undefined;
          activeUserId = undefined;
          activeSyncId = undefined;
          suspendConnection = undefined;
        }
        clearTimeout(viewTimer);
        pendingView = undefined;
        clearTimeout(debounce);
        clearInterval(poll);
        window.removeEventListener('voxcue-local-change', changed);
        window.removeEventListener('online', online);
      };
    },
    async configure(kind, enabled) {
      await perform(async () => {
        if (!engine) throw Error('同步服务尚未准备好。');
        if (enabled) {
          const owner = localStorage.getItem('voxcue-sync-owner');
          // Existing local data stays on this device. Never silently send it to a different cloud identity.
          const userId = activeUserId;
          if (!userId) throw Error('请先登录 VoxCue 账号。');
          if (owner && owner !== userId)
            throw Error('本机资料已绑定其他 VoxCue 账号，请切回原账号后同步。');
          localStorage.setItem('voxcue-sync-owner', userId);
        }
        await engine.configure({
          ...get().preferences,
          enabled: { ...get().preferences.enabled, [kind]: enabled },
        });
      });
    },
    async refresh() {
      await perform(async () => {
        await engine?.request(true);
      });
    },
    async refreshStorage() {
      await perform(async () => {
        if (!engine) throw Error('同步服务尚未准备好。');
        await engine.refreshStorage();
      });
    },
    async remove(key) {
      const epoch = generation;
      try {
        if (!engine) throw Error('同步服务尚未准备好。');
        await engine.removeCloud(key);
        return true;
      } catch (error) {
        if (epoch === generation)
          set({ error: error instanceof Error ? error.message : '删除云端数据失败。' });
        return false;
      }
    },
    async resume(key) {
      await perform(async () => {
        await engine?.resume(key);
      });
    },
    async pause(key) {
      await perform(async () => {
        if (!engine) throw Error('同步服务尚未准备好。');
        await engine.pause(key);
      });
    },
    submitResolutions(owner, choices) {
      return activeUserId === owner && !!engine?.submitResolutions(choices);
    },
  };
});
