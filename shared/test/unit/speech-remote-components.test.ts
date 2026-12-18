import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { SpeechEngine } from '../../electron/backend/speech/engine';
import { loadEndpointModel } from '../../electron/backend/speech/models';
import { speechComponent } from '../../electron/contracts/speechSettings';
import type { SpeechModelId } from '../../electron/contracts/speech';

const roots: string[] = [];
vi.mock('node:crypto', { spy: true });
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const server = { protocol: 'funasr' as const, url: 'ws://127.0.0.1:1', token: '', name: 'Synthetic server' };

it('remote recognition has no local ASR component requirement while local models retain theirs', () => {
  expect(speechComponent({ sources: ['system'] })).toBe('speech');
  expect(speechComponent({ sources: ['system'], speechModel: 'paraformer' })).toBe('speech');
  expect(speechComponent({ sources: ['system'], speechModel: 'qwen' })).toBe('qwen');
  for (const speechModel of ['api', 'server'] as const)
    expect(speechComponent({ sources: ['system'], speechModel })).toBeUndefined();
});

it('constructs a remote engine without ASR weights and keeps the local ASR check', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'voxcue-remote-components-'));
  roots.push(directory);
  const engine = new SpeechEngine(directory, vi.fn(), server, 'verified-bundled-vad.onnx');
  engine.close();
  expect(() => new SpeechEngine(directory, vi.fn())).toThrow('Paraformer 模型未安装');
});

it('rejects a missing or corrupt endpoint model instead of allowing an unchecked remote fallback', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'voxcue-remote-vad-'));
  roots.push(directory);
  const missing = path.join(directory, 'missing.onnx');
  const corrupt = path.join(directory, 'silero_vad.onnx');
  await expect(loadEndpointModel([missing])).rejects.toThrow('缺少语音断句模型');
  await writeFile(corrupt, Buffer.alloc(643854));
  await expect(loadEndpointModel([missing, corrupt])).rejects.toThrow('语音断句模型校验失败');
});

it('checks the next endpoint model after a corrupt first candidate', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'voxcue-remote-vad-'));
  roots.push(directory);
  const first = path.join(directory, 'corrupt.onnx'), second = path.join(directory, 'valid.onnx');
  await writeFile(first, Buffer.alloc(643854));
  await writeFile(second, Buffer.alloc(643854, 1));
  const digest = vi.fn().mockReturnValueOnce('0'.repeat(64))
    .mockReturnValueOnce('9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6');
  const update = vi.fn(() => ({ digest }));
  vi.mocked(createHash).mockReturnValue({ update } as unknown as ReturnType<typeof createHash>);
  try {
    await expect(loadEndpointModel([first, second])).resolves.toBe(second);
    expect(digest).toHaveBeenCalledTimes(2);
  } finally {
    vi.mocked(createHash).mockReset();
  }
});

function worker() {
  let receive!: (message: object) => void;
  const postMessage = vi.fn();
  const construct = vi.fn();
  const endpoint = vi.fn(async (_files: string[]) => 'verified-native/silero_vad.onnx');
  const settlement = Promise.withResolvers<void>();
  const flushed = Promise.withResolvers<void>();
  const flush = vi.fn(() => flushed.promise);
  const close = vi.fn(() => settlement.promise);
  class Engine {
    constructor(...args: unknown[]) { construct(...args); }
    close = close;
    flush = flush;
    processedThrough() { return 0; }
    canSwitch() { return true; }
  }
  const code = ts.transpileModule(readFileSync(new URL('../../electron/backend/speech/recognizer-worker.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  new Function('require', 'exports', code)((id: string) => {
    if (id === 'node:worker_threads') return { parentPort: { postMessage,
      on(event: string, callback: typeof receive) { if (event === 'message') receive = callback; } } };
    if (id === './engine') return { SpeechEngine: Engine };
    if (id === './qwen') return { QwenEngine: class {} };
    if (id === './models') return { loadEndpointModel: endpoint };
    throw Error('Unexpected worker dependency: ' + id);
  }, {});
  return { receive, postMessage, construct, endpoint, settlement, flushed, flush, close };
}

it('cancels promptly but returns a pending flush before acknowledging worker shutdown', async () => {
  const f = worker();
  f.receive({ id: 1, op: 'init', speechModel: 'server', server });
  await vi.waitFor(() => expect(f.postMessage).toHaveBeenCalledOnce());
  f.postMessage.mockClear();
  f.receive({ id: 2, op: 'flush', reason: 'stop' });
  await vi.waitFor(() => expect(f.flush).toHaveBeenCalledOnce());
  f.receive({ id: 3, op: 'close' });
  expect(f.close).toHaveBeenCalledOnce();
  f.settlement.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(f.postMessage).not.toHaveBeenCalled();
  f.flushed.resolve();
  await vi.waitFor(() => expect(f.postMessage.mock.calls.map(([reply]) => reply.id)).toEqual([2, 3]));
  expect(f.postMessage.mock.calls[0][0].error).toBeUndefined();
});

it('only acknowledges worker retirement after engine usage settlement', async () => {
  const f = worker();
  f.receive({ id: 1, op: 'init', speechModel: 'api', server });
  await vi.waitFor(() => expect(f.postMessage).toHaveBeenCalledOnce());
  f.postMessage.mockClear();
  f.receive({ id: 2, op: 'close' });
  await new Promise(resolve => setImmediate(resolve));
  expect(f.postMessage).not.toHaveBeenCalled();
  f.settlement.resolve();
  await vi.waitFor(() => expect(f.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 2 })));
});

it.each(['server', 'api', 'paraformer'] as const)('loads only the verified endpoint resource for %s initialization', async (speechModel: SpeechModelId) => {
  const f = worker();
  const legacyModels = ['native/silero_vad.onnx', 'optional-asr/silero_vad.onnx'];
  f.receive({ id: 1, op: 'init', directory: 'missing-asr', speechModel, server, legacyModels });
  await vi.waitFor(() => expect(f.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 1, value: {} }));
  if (speechModel === 'paraformer') {
    expect(f.endpoint).not.toHaveBeenCalled();
    expect(f.construct).toHaveBeenCalledExactlyOnceWith('missing-asr', expect.any(Function), undefined, undefined);
  } else {
    expect(f.endpoint).toHaveBeenCalledExactlyOnceWith(legacyModels);
    expect(f.construct).toHaveBeenCalledExactlyOnceWith('missing-asr', expect.any(Function), server,
      'verified-native/silero_vad.onnx');
  }
});

it('does not initialize an API engine after endpoint verification fails', async () => {
  const f = worker();
  f.endpoint.mockRejectedValueOnce(Error('synthetic VAD integrity failure'));
  f.receive({ id: 1, op: 'init', directory: 'missing-asr', speechModel: 'api', server });
  await vi.waitFor(() => expect(f.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 1, error: 'synthetic VAD integrity failure' }));
  expect(f.construct).not.toHaveBeenCalled();
});
