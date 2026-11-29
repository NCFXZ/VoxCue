import { afterEach, expect, it, vi } from 'vitest';
import { ProfileSpeechApiKeys } from '../../electron/application/speechApiKeys';
import type { SpeechServerAccess } from '../../electron/contracts/speech';

const key = 'synthetic-model-scoped-key';
const refused = () => Error('语音服务未接受密钥或令牌，请检查后重试。');
function setup(verify: (access: SpeechServerAccess, signal: AbortSignal) => Promise<void>) {
  const store = {
    list: vi.fn(async () => []), read: vi.fn(async () => ({ key })),
    save: vi.fn(async () => {}), remove: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
  };
  return { store, keys: new ProfileSpeechApiKeys(store, { verify }) };
}
afterEach(() => vi.restoreAllMocks());

it('accepts a key enabled only for Volcengine 1.0 without changing its recognition model', async () => {
  const verify = vi.fn(async (access: SpeechServerAccess) => {
    if (access.model !== 'volc.bigasr.sauc.duration') throw refused();
  });
  const { keys, store } = setup(verify);
  const check = vi.fn();
  await expect(keys.configure('volcengine', async () => key, check, new AbortController().signal)).resolves.toBe(true);
  expect(verify.mock.calls.map(([access]) => access.model)).toEqual([
    'volc.seedasr.sauc.duration', 'volc.bigasr.sauc.duration',
  ]);
  expect(store.save).toHaveBeenCalledExactlyOnceWith('volcengine', { key }, expect.any(AbortSignal));
  expect(check).toHaveBeenCalledOnce();
  await expect(keys.access('volcengine', 'volc.bigasr.sauc.duration')).resolves.toMatchObject({
    model: 'volc.bigasr.sauc.duration', token: key,
  });
});

it('stops probing after the first supported model succeeds', async () => {
  const verify = vi.fn(async () => {});
  const { keys, store } = setup(verify);
  await expect(keys.configure('volcengine', async () => key, vi.fn(), new AbortController().signal)).resolves.toBe(true);
  expect(verify).toHaveBeenCalledOnce();
  expect(store.save).toHaveBeenCalledOnce();
});

it('never saves a key if every supported model refuses it', async () => {
  const verify = vi.fn(async () => { throw refused(); });
  const { keys, store } = setup(verify);
  await expect(keys.configure('volcengine', async () => key, vi.fn(), new AbortController().signal))
    .resolves.toEqual({ inputError: refused().message });
  expect(verify).toHaveBeenCalledTimes(2);
  expect(store.save).not.toHaveBeenCalled();
});

it('does not probe another region or provider when the Singapore model is unavailable', async () => {
  const verify = vi.fn(async () => { throw refused(); });
  const { keys, store } = setup(verify);
  await expect(keys.configure('aliyun', async () => key, vi.fn(), new AbortController().signal, 'singapore'))
    .resolves.toEqual({ inputError: refused().message });
  expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    model: 'fun-asr-realtime', url: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  }), expect.any(AbortSignal));
  expect(store.save).not.toHaveBeenCalled();
});

it('shares one bounded deadline across model permission checks', async () => {
  const expiration = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(expiration.signal);
  const verify = vi.fn(async (access: SpeechServerAccess, _signal: AbortSignal) => {
    if (access.model === 'volc.seedasr.sauc.duration') throw refused();
  });
  const { keys } = setup(verify);
  await expect(keys.configure('volcengine', async () => key, vi.fn(), new AbortController().signal)).resolves.toBe(true);
  expect(timeout).toHaveBeenCalledExactlyOnceWith(30000);
  expect(verify.mock.calls[0][1]).toBe(verify.mock.calls[1][1]);
});

it('stops model checks and saving when their shared deadline expires', async () => {
  const expiration = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(expiration.signal);
  const verify = vi.fn(async () => {
    expiration.abort(new DOMException('synthetic timeout', 'TimeoutError'));
    throw refused();
  });
  const { keys, store } = setup(verify);
  await expect(keys.configure('volcengine', async () => key, vi.fn(), new AbortController().signal))
    .resolves.toEqual({ inputError: expect.any(String) });
  expect(verify).toHaveBeenCalledOnce();
  expect(store.save).not.toHaveBeenCalled();
});

it('does not try another model or persist after owner cancellation', async () => {
  const owner = new AbortController();
  const verify = vi.fn(async () => { owner.abort(); throw refused(); });
  const { keys, store } = setup(verify);
  await expect(keys.configure('volcengine', async () => key, vi.fn(), owner.signal)).rejects.toThrow();
  expect(verify).toHaveBeenCalledOnce();
  expect(store.save).not.toHaveBeenCalled();
});

it('rechecks current permissions before saving a key validated on an alternate model', async () => {
  const verify = vi.fn(async (access: SpeechServerAccess) => {
    if (access.model === 'volc.seedasr.sauc.duration') throw refused();
  });
  const { keys, store } = setup(verify);
  await expect(keys.configure('volcengine', async () => key, () => { throw Error('owner changed'); },
    new AbortController().signal)).rejects.toThrow('owner changed');
  expect(store.save).not.toHaveBeenCalled();
});
