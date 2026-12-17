import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sdk = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@microsoft/copilot-sdk', () => ({
  CopilotClient: class {
    constructor(options: unknown) {
      return sdk.create(options);
    }
  },
  RuntimeConnection: { forSpawnedStdio: (options: unknown) => options },
}));
import { CopilotRuntime } from '../../electron/backend/copilot/runtime';
import {
  ProviderCredentialAccess,
  ProviderCredentialUnavailable,
} from '../../electron/backend/auth/providerCredentialAccess';

const roots: string[] = [];
const runtimes: CopilotRuntime[] = [];
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function client() {
  return {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    forceStop: vi.fn(async () => {}),
    createSession: vi.fn(async () => ({ sessionId: 'owned-control' })),
    deleteSession: vi.fn(async () => {}),
  };
}
async function runtime(...clients: ReturnType<typeof client>[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-copilot-runtime-'));
  roots.push(root);
  sdk.create.mockImplementation(() => clients.shift());
  const value = new CopilotRuntime(root);
  runtimes.push(value);
  return value;
}
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(runtimes.splice(0).map((value) => value.stop()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  sdk.create.mockReset();
});

it('运行时按目标解析系统代理，保留显式直连，解析失败、取消及不支持的代理不得绕行', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-copilot-network-'));
  roots.push(root);
  const resolve = vi.fn<(url: string) => Promise<string>>();
  sdk.create.mockReturnValue(client());
  const runtime = new CopilotRuntime(root, undefined, resolve);
  runtimes.push(runtime);
  await runtime.client();
  const { network } = sdk.create.mock.calls[0][0];
  expect(network.scope).toBe('runtime');
  const controller = new AbortController();
  const route = (url = 'https://api.github.test/') => network.resolveProxy({ url }, controller.signal);
  for (const proxy of ['PROXY 127.0.0.1:8080; DIRECT', 'HTTPS [::1]:9000', 'DIRECT']) {
    resolve.mockResolvedValueOnce(proxy);
    await expect(route()).resolves.toBe(proxy);
  }
  resolve.mockResolvedValueOnce('PROXY 127.0.0.1:7890; SOCKS5 127.0.0.1:7891; DIRECT');
  await expect(route()).resolves.toBe('PROXY 127.0.0.1:7890');
  resolve.mockResolvedValueOnce('SOCKS5 127.0.0.1:7891; PROXY 127.0.0.1:7890; DIRECT');
  await expect(route()).resolves.toBe('PROXY 127.0.0.1:7890');
  for (const unsupported of ['', 'SOCKS5 127.0.0.1:1080; DIRECT', 'QUIC proxy.example:443']) {
    resolve.mockResolvedValueOnce(unsupported);
    await expect(route()).rejects.toThrow('Unsupported');
  }
  resolve.mockRejectedValueOnce(Error('no route'));
  await expect(route()).rejects.toThrow('no route');
  resolve.mockReturnValueOnce(deferred<string>().promise);
  const pending = route('wss://example.test/');
  expect(resolve).toHaveBeenLastCalledWith('wss://example.test/');
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
});

it('握手卡住时仍可退休 SDK，迟到旧启动不替换新的运行时', async () => {
  const first = client(),
    second = client();
  const handshake = deferred<void>();
  first.start.mockImplementation(() => handshake.promise);
  first.stop.mockImplementation(() => new Promise(() => {}));
  const value = await runtime(first, second);
  const opening = value.client().catch((error) => error);
  await vi.waitFor(() => expect(first.start).toHaveBeenCalledOnce());
  vi.useFakeTimers();
  const closing = value.stop();
  expect(value.stop()).toBe(closing);
  await expect(value.client()).rejects.toThrow('stopping');
  await vi.advanceTimersByTimeAsync(5000);
  await closing;
  expect(first.forceStop).toHaveBeenCalledOnce();
  expect(await value.client()).toBe(second);
  handshake.resolve();
  expect(await opening).toBeInstanceOf(Error);
  expect(await value.client()).toBe(second);
  expect(sdk.create).toHaveBeenCalledTimes(2);
});

it.each(['success', 'failure'])(
  '控制会话创建无响应时关停有界，迟到 %s 不恢复或清除新会话',
  async (result) => {
    const first = client(),
      second = client();
    const creation = deferred<{ sessionId: string }>();
    first.createSession.mockImplementation(() => creation.promise);
    const value = await runtime(first, second);
    const opening = value.control().catch((error) => error);
    await vi.waitFor(() => expect(first.createSession).toHaveBeenCalledOnce());
    vi.useFakeTimers();
    const closing = value.stop();
    await vi.advanceTimersByTimeAsync(5000);
    await closing;
    expect(first.forceStop).toHaveBeenCalledOnce();
    const current = await value.control();
    if (result === 'success') creation.resolve({ sessionId: 'retired-control' });
    else creation.reject(Error('synthetic old session failure'));
    expect(await opening).toBeInstanceOf(Error);
    expect(await value.control()).toBe(current);
    expect(second.createSession).toHaveBeenCalledOnce();
  },
);

it('控制会话尚未创建就关停时，不在已退休的 SDK 上发起创建', async () => {
  const native = client();
  const value = await runtime(native);
  await value.client();
  const opening = value.control().catch((error) => error);
  await value.stop();
  expect(await opening).toBeInstanceOf(Error);
  expect(native.createSession).not.toHaveBeenCalled();
  expect(native.stop).toHaveBeenCalledOnce();
});

it('正常关停先删除自有控制会话再停止 SDK，不强制结束', async () => {
  const native = client();
  const value = await runtime(native);
  await value.control();
  await value.stop();
  expect(native.deleteSession).toHaveBeenCalledExactlyOnceWith('owned-control');
  expect(native.stop).toHaveBeenCalledOnce();
  expect(native.forceStop).not.toHaveBeenCalled();
  expect(native.deleteSession.mock.invocationCallOrder[0]).toBeLessThan(
    native.stop.mock.invocationCallOrder[0],
  );
});

it.each([false, true])(
  '钥匙串拒绝直接结束自有进程，即使正常关停已经开始：%s',
  async (alreadyStopping) => {
    const native = client();
    const root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-copilot-runtime-'));
    roots.push(root);
    sdk.create.mockReturnValue(native);
    const gate = new ProviderCredentialAccess('copilot', () => void value.stop());
    const value = new CopilotRuntime(root, gate);
    runtimes.push(value);
    await value.control();
    const closing = alreadyStopping ? value.stop() : undefined;
    gate.block();
    await (closing ?? value.stop());
    expect(native.forceStop).toHaveBeenCalledTimes(1);
    expect(native.deleteSession).not.toHaveBeenCalled();
    expect(native.stop).not.toHaveBeenCalled();
    await expect(value.client()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    await expect(value.control()).rejects.toBeInstanceOf(ProviderCredentialUnavailable);
    expect(sdk.create).toHaveBeenCalledTimes(1);
  },
);
