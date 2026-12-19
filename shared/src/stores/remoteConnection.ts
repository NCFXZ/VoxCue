import { create } from 'zustand';
import type {
  RemoteConnectionCall,
  RemoteConnectionResult,
  RemoteConnectionState,
  RemotePairing,
} from '../../electron/contracts/remoteConnection';
import { userError } from '../services/errors';

interface RemoteConnectionStore {
  state: RemoteConnectionState | null;
  pairing: RemotePairing | null;
  loading: boolean;
  approvingId?: string;
  error: string | null;
  dialogOpen: boolean;
  dialogRevision?: number;
  interrupted: boolean;
  setDialogOpen(open: boolean): void;
  start(): Promise<void>;
  refreshPairing(): Promise<void>;
  disconnect(): Promise<void>;
  approve(id: string): Promise<void>;
  reject(id: string): Promise<void>;
  connectEvents(): () => void;
}

export const useRemoteConnection = create<RemoteConnectionStore>((set, get) => {
  const receive = (state: RemoteConnectionState, pairing?: RemotePairing) => {
    const previous = get().state;
    if (previous && state.revision < previous.revision) return;
    set({
      state,
      error: state.error,
      interrupted: ['off', 'connected'].includes(state.status)
        ? false
        : state.status === 'reconnecting' ||
          (state.status === 'error' && previous?.status === 'connected') ||
          get().interrupted,
      // The server consumes the one-use URL as soon as it receives a pairing
      // request, even if the desktop later declines it or the phone times out.
      pairing: state.status === 'waiting' && !state.pending
        ? pairing ?? (previous?.pairingRevision === state.pairingRevision ? get().pairing : null)
        : null,
      ...(state.status === 'off' && previous && previous.status !== 'off' ? { dialogOpen: false } : {}),
    });
  };
  const receiveResult = (result: RemoteConnectionResult) => {
    receive(result.state, result.pairing);
  };
  const run = async (call: RemoteConnectionCall): Promise<void> => {
    if (get().loading) return;
    const issuing = (call.op === 'start' || call.op === 'pair') && get().dialogOpen;
    set({ loading: true, approvingId: call.op === 'approve' ? call.id : undefined, error: null });
    try {
      if (!window.desktop?.remoteConnection) throw Error('设备连接需要在 VoxCue 桌面应用中使用。');
      const result = await window.desktop.remoteConnection(call);
      if (issuing && result.pairing) set({ dialogRevision: result.state.pairingRevision });
      receiveResult(result);
    } catch (error) {
      set({
        error: userError(error, '设备连接操作失败，请重试。'),
        ...(call.op === 'start' || call.op === 'pair' ? { pairing: null } : {}),
      });
    } finally {
      set({ loading: false, approvingId: undefined });
      // Closing during start/refresh must retire the invitation returned by that request.
      if (issuing && !get().dialogOpen) await cancelInvitation();
    }
  };
  const cancelInvitation = async () => {
    const { state, dialogRevision } = get();
    set({ dialogRevision: undefined, pairing: null });
    if (dialogRevision !== undefined && state?.status === 'waiting' && state.pairingRevision === dialogRevision)
      await run({ op: 'cancelPairing', revision: dialogRevision });
  };
  return {
    state: null,
    pairing: null,
    loading: false,
    error: null,
    dialogOpen: false,
    interrupted: false,
    setDialogOpen(dialogOpen) {
      if (dialogOpen === get().dialogOpen) return;
      set({ dialogOpen });
      if (!dialogOpen && !get().loading) void cancelInvitation();
    },
    start: () => run({ op: 'start' }),
    refreshPairing: () => run({ op: 'pair' }),
    disconnect: () => run({ op: 'disconnect' }),
    approve: (id) => run({ op: 'approve', id }),
    reject: (id) => run({ op: 'reject', id }),
    connectEvents() {
      const desktop = window.desktop;
      if (!desktop?.remoteConnection || !desktop.onRemoteConnection) return () => {};
      let active = true;
      const unsubscribe = desktop.onRemoteConnection((state) => {
        if (active) receive(state);
      });
      void desktop.remoteConnection({ op: 'status' }).then(
        (result) => {
          if (active) receiveResult(result);
        },
        () => {
          if (active) set({ error: '无法读取设备连接状态，请重试。' });
        },
      );
      return () => {
        active = false;
        unsubscribe();
      };
    },
  };
});
