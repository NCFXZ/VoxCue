import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  RemoteConnectionResult,
  RemoteConnectionState,
} from '../../electron/contracts/remoteConnection';
import { useRemoteConnection } from '../../src/stores/remoteConnection';

const state = (
  revision: number,
  status: RemoteConnectionState['status'] = 'waiting',
): RemoteConnectionState => ({
  revision,
  status,
  addresses: ['192.0.2.1'],
  clientName: null,
  pending: null,
  error: null,
});
let receive: (state: RemoteConnectionState) => void;
const call = vi.fn();
beforeEach(() => {
  call.mockReset();
  useRemoteConnection.setState({
    state: null,
    pairing: null,
    loading: false,
    approvingId: undefined,
    error: null,
    dialogOpen: false,
    dialogRevision: undefined,
    interrupted: false,
  });
  vi.stubGlobal('window', {
    desktop: {
      remoteConnection: call,
      onRemoteConnection: (callback) => {
        receive = callback;
        return () => {};
      },
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

it.each([-1, 60_000])('closing a displayed QR retires its invitation exactly once (expiry offset %i)', async offset => {
  const store = useRemoteConnection.getState;
  call.mockResolvedValueOnce({
    state: { ...state(10), pairingRevision: 2 },
    pairing: { url: 'http://192.0.2.1/', expiresAt: Date.now() + offset },
  }).mockResolvedValueOnce({ state: state(11, 'off') });
  store().setDialogOpen(true);
  await store().start();
  store().setDialogOpen(false);
  store().setDialogOpen(false);
  await vi.waitFor(() => expect(store().state?.status).toBe('off'));
  expect(call.mock.calls).toEqual([[{ op: 'start' }], [{ op: 'cancelPairing', revision: 2 }]]);
  expect(store().pairing).toBeNull();
});

it.each(['start', 'refreshPairing'] as const)('cancels only the invitation from an in-flight %s on close', async action => {
  const store = useRemoteConnection.getState;
  const deferred = Promise.withResolvers<RemoteConnectionResult>();
  call.mockReturnValueOnce(deferred.promise).mockResolvedValueOnce({ state: state(11, 'off') });
  store().setDialogOpen(true);
  const request = store()[action]();
  store().setDialogOpen(false);
  deferred.resolve({ state: { ...state(10), pairingRevision: 2 }, pairing: { url: 'http://192.0.2.1/', expiresAt: 9999 } });
  await request;
  expect(call).toHaveBeenLastCalledWith({ op: 'cancelPairing', revision: 2 });
  expect(store()).toMatchObject({ dialogOpen: false, pairing: null, loading: false, state: { status: 'off' } });
});

it.each(['waiting', 'connected', 'reconnecting'] as const)('does not cancel a newer %s state from an old QR', status => {
  useRemoteConnection.setState({ dialogOpen: true, dialogRevision: 2, state: { ...state(12, status), pairingRevision: 3 } });
  useRemoteConnection.getState().setDialogOpen(false);
  expect(call).not.toHaveBeenCalled();
});

it('limits approval feedback to the selected device and releases it after failure', async () => {
  const store = useRemoteConnection.getState;
  call.mockRejectedValueOnce(Error('approval failed'));
  const approval = store().approve('first');
  expect(store().approvingId).toBe('first');
  await approval;
  expect(store().approvingId).toBeUndefined();
  call.mockResolvedValueOnce({ state: state(1) });
  const rejection = store().reject('second');
  expect(store().loading).toBe(true);
  expect(store().approvingId).toBeUndefined();
  await rejection;
  expect(store().loading).toBe(false);
});

it.each(['decline', 'timeout'])('discards a scanned URL on request and keeps it retired after %s', async action => {
  const first = { url: 'http://192.0.2.1/#first', expiresAt: Date.now() + 120000 };
  const next = { ...first, url: 'http://192.0.2.1/#next' };
  call.mockResolvedValueOnce({ state: state(1) });
  const store = useRemoteConnection.getState();
  const unsubscribe = store.connectEvents();
  try {
    call.mockResolvedValueOnce({ state: state(2), pairing: first });
    await store.start();
    expect(useRemoteConnection.getState().pairing).toEqual(first);
    receive({ ...state(3), pending: { id: 'one', name: 'Fixture', code: '012345' } });
    expect(useRemoteConnection.getState().pairing).toBeNull();
    if (action === 'decline') {
      call.mockResolvedValueOnce({ state: state(4) });
      await store.reject('one');
    } else receive(state(4));
    expect(useRemoteConnection.getState().pairing).toBeNull();
    call.mockResolvedValueOnce({ state: state(5), pairing: next });
    await store.refreshPairing();
    expect(useRemoteConnection.getState().pairing).toEqual(next);
  } finally {
    unsubscribe();
  }
});

it('discards the previous URL when refreshing fails or the service stops', async () => {
  const pairing = { url: 'http://192.0.2.1/#one-use', expiresAt: Date.now() + 120000 };
  const store = useRemoteConnection.getState();
  call.mockResolvedValueOnce({ state: state(1) });
  const unsubscribe = store.connectEvents();
  try {
    call.mockResolvedValueOnce({ state: state(2), pairing });
    await store.start();
    call.mockRejectedValueOnce(Error("Error invoking remote method 'remote:connection': Error: 刷新失败"));
    await store.refreshPairing();
    expect(useRemoteConnection.getState().pairing).toBeNull();
    expect(useRemoteConnection.getState().error).toBe('刷新失败');
    call.mockResolvedValueOnce({ state: state(3), pairing });
    await store.refreshPairing();
    expect(useRemoteConnection.getState().pairing).toEqual(pairing);
    receive(state(4, 'error'));
    expect(useRemoteConnection.getState().pairing).toBeNull();
  } finally {
    unsubscribe();
  }
});

it('does not let a late status response replace a newer event or return a stale pairing QR', async () => {
  let resolve!: (result: RemoteConnectionResult) => void;
  call.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const disconnect = useRemoteConnection.getState().connectEvents();
  receive(state(3, 'connected'));
  resolve({ state: state(1), pairing: { url: 'http://192.0.2.1/#expired', expiresAt: 1000 } });
  await Promise.resolve();
  expect(useRemoteConnection.getState().state?.status).toBe('connected');
  expect(useRemoteConnection.getState().pairing).toBeNull();
  disconnect();
});

it('keeps the QR transient and clears it after connection or explicit disconnection', async () => {
  call.mockResolvedValueOnce({
    state: state(1),
    pairing: { url: 'http://192.0.2.1/#one-use', expiresAt: 1000 },
  });
  await useRemoteConnection.getState().start();
  expect(call).toHaveBeenLastCalledWith({ op: 'start' });
  expect(useRemoteConnection.getState().pairing?.expiresAt).toBe(1000);
  useRemoteConnection.getState().setDialogOpen(true);
  call.mockResolvedValueOnce({ state: state(2, 'off') });
  await useRemoteConnection.getState().disconnect();
  expect(call).toHaveBeenLastCalledWith({ op: 'disconnect' });
  expect(useRemoteConnection.getState().pairing).toBeNull();
  expect(useRemoteConnection.getState().dialogOpen).toBe(false);
});

it('surfaces failures, releases the loading guard and retries with the requested pairing operation', async () => {
  call.mockRejectedValueOnce(Error('Synthetic connection failure'));
  await useRemoteConnection.getState().start();
  expect(useRemoteConnection.getState().error).toBe('Synthetic connection failure');
  expect(useRemoteConnection.getState().loading).toBe(false);
  call.mockResolvedValueOnce({ state: state(1) });
  await useRemoteConnection.getState().refreshPairing();
  expect(call).toHaveBeenLastCalledWith({ op: 'pair' });
  expect(useRemoteConnection.getState().error).toBeNull();
});

it('retains an unexpected interruption through expired resume waiting and clears it after reconnection', async () => {
  call.mockResolvedValue({ state: state(1) });
  const dispose = useRemoteConnection.getState().connectEvents();
  await Promise.resolve();
  expect(useRemoteConnection.getState().interrupted).toBe(false);
  receive(state(2, 'connected'));
  receive(state(3, 'reconnecting'));
  expect(useRemoteConnection.getState().interrupted).toBe(true);
  receive(state(4, 'waiting'));
  expect(useRemoteConnection.getState().interrupted).toBe(true);
  receive(state(5, 'error'));
  expect(useRemoteConnection.getState().interrupted).toBe(true);
  receive(state(6, 'connected'));
  expect(useRemoteConnection.getState().interrupted).toBe(false);
  dispose();
});

it('does not treat first pairing errors or an explicit disconnect as an unexpected interruption', async () => {
  call.mockResolvedValue({ state: state(1, 'error') });
  const dispose = useRemoteConnection.getState().connectEvents();
  await Promise.resolve();
  expect(useRemoteConnection.getState().interrupted).toBe(false);
  receive(state(2, 'reconnecting'));
  expect(useRemoteConnection.getState().interrupted).toBe(true);
  receive(state(3, 'off'));
  expect(useRemoteConnection.getState().interrupted).toBe(false);
  dispose();
});

it('keeps an explicit phone disconnection from connected to waiting silent', async () => {
  call.mockResolvedValue({ state: state(1, 'connected') });
  const dispose = useRemoteConnection.getState().connectEvents();
  await Promise.resolve();
  receive(state(2, 'waiting'));
  expect(useRemoteConnection.getState().interrupted).toBe(false);
  dispose();
});
