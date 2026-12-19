import { create } from 'zustand';
import type { UpdateAction, UpdateCall, UpdateState } from '../../electron/contracts/updates';
import { compareVersions } from '../../electron/contracts/versions';
import { recordUpdateLaunch, saveUpdateNotice, updateCall } from '../services/updates';

const statusError = '无法读取更新状态，请重试。';
const retryReminder = 'retry-install-check';

interface UpdatesStore {
  state: UpdateState | null;
  error: string | null;
  noticeVersion: string | null;
  noticeError: string | null;
  manualDownloadVersion: string | null;
  dismissedReminder: string | null;
  dismissNotice(): void;
  dismissReminder(): void;
  connect(): () => void;
  run(call: UpdateAction | UpdateCall): Promise<void>;
}

// The main process owns the delay. A fast check keeps the downloaded artwork
// and only disables the controls, even when another window started the install.
export function updateInstallFeedback(state: UpdateState | null) {
  if (state?.phase !== 'installing' || state.installCheck === 'pending') return null;
  return state.installCheck === 'visible'
    ? { label: '正在检查…', summary: '正在检查更新…', sidebar: '正在检查…' }
    : { label: '准备更新…', summary: '正在保存聊天并准备更新…', sidebar: '正在准备更新' };
}

export function selectUpdateActionPhase({ state, manualDownloadVersion }: UpdatesStore) {
  // An unverified candidate version must not expose either download or restart.
  if (state?.retryInstallCheck) return state.phase === 'error' ? 'check' : 'checking';
  if (!state?.availableVersion) return null;
  try {
    if (compareVersions(state.availableVersion, state.currentVersion) <= 0) return null;
  } catch {
    return null;
  }
  switch (state.phase) {
    case 'available':
    case 'error':
      return state.autoDownload ? null : 'available';
    case 'downloading':
      return !state.autoDownload && manualDownloadVersion === state.availableVersion
        ? 'downloading'
        : null;
    case 'downloaded':
    case 'installing':
      return updateInstallFeedback(state) ? 'installing' : 'downloaded';
    default:
      return null;
  }
}

function reminderKey(store: UpdatesStore, phase: ReturnType<typeof selectUpdateActionPhase>) {
  if (phase === 'check' || phase === 'checking') return retryReminder;
  const version = store.state?.availableVersion;
  if (!version || !phase) return null;
  const action = phase === 'available' || phase === 'downloading' ? 'download' : 'install';
  return `${version}:${action}`;
}

export function selectUpdateReminder(store: UpdatesStore) {
  const phase = selectUpdateActionPhase(store);
  return reminderKey(store, phase) === store.dismissedReminder ? null : phase;
}

export const useUpdates = create<UpdatesStore>((set, get) => {
  let manualDownloadRequest: symbol | undefined;
  const receive = (state: UpdateState) => {
    if (get().state && state.revision < get().state!.revision) return;
    if (get().state?.currentVersion !== state.currentVersion) {
      try {
        set({ noticeVersion: recordUpdateLaunch(localStorage, state.currentVersion), noticeError: null });
      } catch {
        set({ noticeVersion: null, noticeError: null });
      }
    }
    const resetDismissal = !state.retryInstallCheck && get().dismissedReminder === retryReminder;
    set({ state, error: null, ...(resetDismissal && { dismissedReminder: null }) });
  };
  return {
    state: null,
    error: null,
    noticeVersion: null,
    noticeError: null,
    manualDownloadVersion: null,
    dismissedReminder: null,
    dismissNotice() {
      const version = get().noticeVersion;
      if (!version) return;
      try {
        saveUpdateNotice(localStorage, version, false);
        set({ noticeVersion: null, noticeError: null });
      } catch {
        set({ noticeError: '无法保存提示设置，请重试。' });
      }
    },
    dismissReminder() {
      const store = get();
      set({ dismissedReminder: reminderKey(store, selectUpdateActionPhase(store)) });
    },
    connect() {
      // Each main window gets a fresh reminder. Dismissal is held in memory.
      set({ dismissedReminder: null });
      let active = true;
      const unsubscribe = window.desktop?.onUpdateEvent((state) => {
        if (active) receive(state);
      });
      void updateCall('status')
        .then((state) => {
          if (active) receive(state);
        })
        .catch(() => {
          if (active && !get().state) set({ error: statusError });
        });
      return () => {
        active = false;
        unsubscribe?.();
      };
    },
    async run(op) {
      const state = get().state;
      const action = typeof op === 'string' ? op : op.op;
      const manualVersion =
        action === 'download' && state && !state.autoDownload && ['available', 'error'].includes(state.phase)
          ? state.availableVersion
          : null;
      // An active background download stays silent if the preference is switched off.
      const request = manualVersion ? Symbol() : undefined;
      if (request) {
        manualDownloadRequest = request;
        set({ error: null, manualDownloadVersion: manualVersion });
      } else set({ error: null });
      try {
        receive(await updateCall(op));
      } catch {
        if (action === 'status') {
          if (!get().state) set({ error: statusError });
        } else set({ error: '更新操作失败，请稍后重试。' });
      } finally {
        if (request && manualDownloadRequest === request) {
          manualDownloadRequest = undefined;
          set({ manualDownloadVersion: null });
        }
      }
    },
  };
});
