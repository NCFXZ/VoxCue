import { create } from 'zustand';
import { useInterviewSettings } from './interviewSettings';
import type {
  ComponentId,
  ComponentState,
  ComponentCall,
} from '../../electron/contracts/components';

interface ComponentsStore {
  state: ComponentState | null;
  requestedDownload?: ComponentId;
  checkedState: ComponentState | null;
  error: string | null;
  connect(): () => void;
  run(call: ComponentCall): Promise<boolean>;
}
export const useComponents = create<ComponentsStore>((set, get) => {
  const receive = (state: ComponentState) => {
    if (!get().state || state.revision >= get().state!.revision) {
      // Pending rows can still be installed while the cache scan is in progress.
      set({
        state,
        error: null,
        ...(state.phase === 'ready' || state.phase === 'needed' ? { checkedState: state } : {}),
      });
      useInterviewSettings.getState().reconcileSpeechModel(state);
    }
  };
  return {
    state: null,
    checkedState: null,
    error: null,
    connect() {
      const api = window.desktop;
      if (!api?.components) return () => {};
      let active = true;
      const unsubscribe = api.onComponentEvent((state) => {
        if (active) receive(state);
      });
      void api
        .components({ op: 'status' })
        .then((state) => {
          if (active) receive(state);
        })
        .catch(() => {
          if (active) set({ error: '无法读取本地组件状态，请重试。' });
        });
      return () => {
        active = false;
        unsubscribe();
      };
    },
    async run(call) {
      if (call.op === 'download') {
        if (get().requestedDownload || get().state?.downloadId) return false;
        set({ requestedDownload: call.id, error: null });
      } else set({ error: null });
      try {
        if (!window.desktop?.components) return false;
        const state = await window.desktop.components(call);
        receive(state);
        return !state.error;
      } catch {
        set({ error: '本地组件操作失败，请重试。' });
        return false;
      } finally {
        if (call.op === 'download') set({ requestedDownload: undefined });
      }
    },
  };
});
export function componentReady(id: ComponentId | undefined) {
  // Browser previews and older synthetic fixtures have no managed desktop components.
  return (
    id === undefined ||
    typeof window === 'undefined' ||
    !window.desktop?.components ||
    useComponents
      .getState()
      .state?.items.some((item) => item.id === id && item.phase === 'ready') === true
  );
}
export function useComponentReady(id: ComponentId | undefined) {
  const state = useComponents((value) => value.state);
  return (
    id === undefined ||
    !window.desktop?.components ||
    state?.items.some((item) => item.id === id && item.phase === 'ready') === true
  );
}
