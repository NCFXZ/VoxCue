import { create } from 'zustand';
import { stopCloudWork } from '../services/cloudLifecycle';
import type {
  CloudAccountCall,
  CloudAccountResult,
  CloudAccountState,
} from '../../electron/contracts/cloudAccount';

interface AccountStore {
  state: CloudAccountState;
  loaded: boolean;
  revision: number;
  exportStatus?: 'busy' | 'saved' | { error: string };
  call(call: CloudAccountCall): Promise<CloudAccountResult>;
  setLocalMode(enabled: boolean): Promise<CloudAccountResult>;
  load(): Promise<void>;
}
let loading: Promise<void> | undefined;
export const useCloudAccount = create<AccountStore>((set, get) => ({
  state: { configured: false, verified: false, user: null },
  loaded: false,
  revision: 0,
  async call(call) {
    const leaving = call.action === 'logout' || call.action === 'delete';
    const owner = get().state.user?.id;
    let result: CloudAccountResult;
    try {
      if (leaving) await stopCloudWork();
      result = window.desktop?.cloudAccount
        ? await window.desktop.cloudAccount(call)
        : { ok: false, state: get().state, error: '请在桌面应用中使用账号服务。' };
    } catch (error) {
      // Shutdown stops the sync worker before either IPC can reject. Reconnect the surviving session.
      if (leaving && owner && owner === get().state.user?.id)
        set({ revision: get().revision + 1 });
      throw error;
    }
    set({
      state: result.state,
      loaded: true,
      revision: get().revision + (leaving ? 1 : 0),
      ...(owner !== result.state.user?.id && get().exportStatus !== 'busy' ? { exportStatus: undefined } : {}),
    });
    return result;
  },
  async load() {
    loading ??= get()
      .call({ action: 'status' })
      .then(() => {})
      .catch(() => set({ loaded: true }))
      .finally(() => {
        loading = undefined;
      });
    await loading;
  },
  async setLocalMode(enabled) {
    if (!enabled) await stopCloudWork();
    if (!window.desktop?.setLocalMode) throw Error('请在桌面应用中切换使用模式。');
    const result = await window.desktop.setLocalMode(enabled);
    set({ state: result.state, loaded: true, revision: get().revision + (result.ok ? 1 : 0),
      ...(result.ok && get().exportStatus !== 'busy' ? { exportStatus: undefined } : {}) });
    return result;
  },
}));
