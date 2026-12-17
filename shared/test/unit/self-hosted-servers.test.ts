import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { ChatEvent, ChatRequest } from '../../electron/contracts/chat';
import {
  exposesServerTraffic,
  parseSelfHostedServerInput,
  type SelfHostedServerInput,
} from '../../electron/contracts/selfHostedServers';
import { validateSpeech } from '../../electron/backend/speech/validation';
import { SelfHostedServerStore, type ServerAccess } from '../../electron/backend/selfHosted/store';
import { createServerChatService, probeServer, readServerModels, verifyServerModels } from '../../electron/backend/selfHosted/service';
import { transcribeSentence, wav16k } from '../../electron/backend/selfHosted/transcription';
import { ProfileSelfHostedServers } from '../../electron/application/selfHostedServers';
import type { UsageLedger } from '../../electron/backend/chat/usage';

const encryption = () => ({
  encrypt: vi.fn<(value: string) => Buffer | Promise<Buffer>>((value) => Buffer.from(value).reverse()),
  decrypt: vi.fn((value: Buffer) => Buffer.from(value).reverse().toString()),
});
const modelInput: SelfHostedServerInput = { kind: 'model', name: '合成服务器', url: 'http://127.0.0.1:11434/v1/' };
const speechInput: SelfHostedServerInput = {
  kind: 'speech', name: '合成语音', url: 'https://asr.example.test/v1', protocol: 'sentence',
};
const sse = (events: unknown[]) =>
  new Response(events.map((value) => 'data: ' + JSON.stringify(value) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
const request = (modelId: string): ChatRequest => ({
  id: 'request', instructions: '答复用户', webSearch: false, turns: [{ role: 'user', content: '测试' }], modelId,
});
const access = (token = 'synthetic-token', model?: string): ServerAccess => ({
  config: { id: '11111111-1111-4111-8111-111111111111', kind: 'model', name: '合成服务器', url: 'http://127.0.0.1:11434/v1', ...(model ? { model } : {}) },
  token,
});

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-self-hosted-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('server input', () => {
  it('normalizes the base URL and keeps only declared fields', () => {
    expect(parseSelfHostedServerInput(modelInput)).toEqual({ ...modelInput, url: 'http://127.0.0.1:11434/v1' });
    expect(parseSelfHostedServerInput(speechInput).protocol).toBe('sentence');
  });
  it('preserves an optional per-model profile proposal setting without adding a legacy default', () => {
    expect(parseSelfHostedServerInput(modelInput)).not.toHaveProperty('allowProfileChanges');
    for (const allowProfileChanges of [true, false])
      expect(parseSelfHostedServerInput({ ...modelInput, allowProfileChanges }).allowProfileChanges).toBe(allowProfileChanges);
  });
  it.each([
    [{ ...modelInput, url: 'http://user:secret@host/v1' }, '用户名或密码'],
    [{ ...modelInput, url: 'http://host/v1?key=1' }, '查询参数'],
    [{ ...modelInput, url: 'ftp://host/v1' }, 'http 或 https'],
    [{ ...modelInput, url: 'ws://host/v1' }, 'http 或 https'],
    [{ ...speechInput, url: 'wss://host/asr' }, '按句上传'],
    [{ ...speechInput, protocol: 'streaming', url: 'https://host/asr' }, 'ws 或 wss'],
    [{ ...modelInput, name: '名称‮' }, '名称'],
    [{ ...modelInput, protocol: 'sentence' }, '配置无效'],
    [{ ...modelInput, extra: true }, '配置无效'],
    ...[null, 0, 'false', {}, undefined].map(allowProfileChanges => [{ ...modelInput, allowProfileChanges }, '配置无效']),
    ...[true, false, undefined].map(allowProfileChanges => [{ ...speechInput, allowProfileChanges }, '配置无效']),
  ])('rejects %j', (value, message) => {
    expect(() => parseSelfHostedServerInput(value)).toThrow(message);
  });
  it('warns only when plain traffic leaves this computer', () => {
    expect(exposesServerTraffic('http://192.168.1.20:8000/v1')).toBe(true);
    expect(exposesServerTraffic('ws://asr.example.test')).toBe(true);
    expect(exposesServerTraffic('http://127.0.0.1:8000/v1')).toBe(false);
    expect(exposesServerTraffic('http://[::1]:8000')).toBe(false);
    expect(exposesServerTraffic('https://example.test')).toBe(false);
  });
  it.each(['my model', 'model+tag', 'a'.repeat(161)])('rejects a manual chat model unusable by request validation: %s', (model) => {
    expect(() => parseSelfHostedServerInput({ ...modelInput, model })).toThrow('模型名称无效');
  });
  it('keeps valid chat ids and the existing speech model naming rules', () => {
    expect(parseSelfHostedServerInput({ ...modelInput, model: 'owner/qwen3:Q4_K_M' }).model).toBe('owner/qwen3:Q4_K_M');
    expect(parseSelfHostedServerInput({ ...speechInput, model: 'speech model+tag' }).model).toBe('speech model+tag');
  });
  it('accepts a speech server only together with its id', () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const start = (options: object) => validateSpeech({ op: 'start', options: { sources: ['system'], ...options } });
    expect(start({ speechModel: 'server', speechServer: id })).toMatchObject({ options: { speechServer: id } });
    expect(() => start({ speechModel: 'server' })).toThrow('Invalid speech server');
    expect(() => start({ speechModel: 'paraformer', speechServer: id })).toThrow('Invalid speech server');
    expect(() => start({ speechModel: 'server', speechServer: '../x' })).toThrow('Invalid speech server');
  });
});

describe('server store', () => {
  it('reads an older encrypted model configuration without inserting a default or rewriting its bytes', async () => {
    const crypto = encryption();
    const store = new SelfHostedServerStore(root, crypto);
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'synthetic-token');
    const file = path.join(root, 'auth-data', 'self-hosted.json');
    const original = await readFile(file, 'utf8');
    crypto.decrypt.mockClear();
    expect((await store.list()).servers[0]).not.toHaveProperty('allowProfileChanges');
    expect(crypto.decrypt).not.toHaveBeenCalled();
    const reopened = new SelfHostedServerStore(root, crypto);
    expect((await reopened.read(id))!.config).not.toHaveProperty('allowProfileChanges');
    expect(await readFile(file, 'utf8')).toBe(original);
  });
  it('persists independent model proposal settings through edits, token retention and reopening', async () => {
    const crypto = encryption();
    const store = new SelfHostedServerStore(root, crypto);
    const input = parseSelfHostedServerInput({ ...modelInput, allowProfileChanges: false });
    const disabled = await store.save(input, 'synthetic-token');
    const enabled = await store.save(parseSelfHostedServerInput({ ...modelInput, name: '另一服务器' }), 'other-token');
    await store.select(disabled);
    await store.save({ ...input, id: disabled, name: '改名后仍关闭' }, null);
    const reopened = new SelfHostedServerStore(root, crypto);
    expect(await reopened.read(disabled)).toMatchObject({ config: { name: '改名后仍关闭', allowProfileChanges: false }, token: 'synthetic-token' });
    expect((await reopened.read(enabled))!.config).not.toHaveProperty('allowProfileChanges');
    expect((await reopened.list()).selected).toBe(disabled);
    await reopened.save({ ...input, id: disabled, allowProfileChanges: true }, null);
    expect(await reopened.read(disabled)).toMatchObject({ config: { allowProfileChanges: true }, token: 'synthetic-token' });
    expect((await reopened.read(enabled))!.config).not.toHaveProperty('allowProfileChanges');
  });
  it('binds the profile proposal setting to encrypted configuration so public metadata cannot re-enable it', async () => {
    const store = new SelfHostedServerStore(root, encryption());
    const id = await store.save(parseSelfHostedServerInput({ ...modelInput, allowProfileChanges: false }), 'synthetic-token');
    const file = path.join(root, 'auth-data', 'self-hosted.json');
    const document = JSON.parse(await readFile(file, 'utf8'));
    document.servers[0].config.allowProfileChanges = true;
    await writeFile(file, JSON.stringify(document));
    await expect(store.read(id)).rejects.toThrow('记录无效');
  });
  it('lists without decrypting, binds tokens to their configuration and keeps them on edit', async () => {
    const crypto = encryption();
    const store = new SelfHostedServerStore(root, crypto);
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'synthetic-token');
    crypto.decrypt.mockClear();
    const listed = await store.list();
    expect(listed).toEqual({ selected: null, servers: [expect.objectContaining({ id, hasToken: true, name: '合成服务器' })] });
    expect(crypto.decrypt).not.toHaveBeenCalled();
    expect(await readFile(path.join(root, 'auth-data', 'self-hosted.json'), 'utf8')).not.toContain('synthetic-token');
    await store.save({ ...parseSelfHostedServerInput(modelInput), id, name: '改名' }, null);
    expect(await store.read(id)).toMatchObject({ config: { name: '改名' }, token: 'synthetic-token' });
    await store.select(id);
    expect((await store.list()).selected).toBe(id);
    await store.remove(id);
    expect(await store.list()).toEqual({ selected: null, servers: [] });
  });
  it('rejects a record whose public address was redirected', async () => {
    const store = new SelfHostedServerStore(root, encryption());
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'synthetic-token');
    const file = path.join(root, 'auth-data', 'self-hosted.json');
    await writeFile(file, (await readFile(file, 'utf8')).replace('127.0.0.1:11434', 'attacker.test'));
    await expect(store.read(id)).rejects.toThrow('记录无效');
  });
  it('selects only model servers', async () => {
    const store = new SelfHostedServerStore(root, encryption());
    const id = await store.save(parseSelfHostedServerInput(speechInput), '');
    await expect(store.select(id)).rejects.toThrow('已被移除');
    expect(await store.read(id)).toMatchObject({ token: '' });
  });
});

describe('model server adapter', () => {
  it('reads OpenAI-compatible models with the token and skips discovery for a configured model', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'qwen3:32b' }, { id: 'qwen3:32b' }, { id: 'llama3' }] }));
    const models = await readServerModels(access(), new AbortController().signal, fetcher);
    expect(models.map((model) => model.id)).toEqual(['qwen3:32b', 'llama3']);
    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:11434/v1/models');
    expect(init?.headers).toEqual({ authorization: 'Bearer synthetic-token' });
    expect(init?.redirect).toBe('error');
    fetcher.mockClear();
    expect(await readServerModels(access('', 'fixed'), new AbortController().signal, fetcher)).toMatchObject([{ id: 'fixed' }]);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('streams Chat Completions and names the server as the reply provider', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'local-model' }] }))
      .mockImplementationOnce(async (url, init) => {
        expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions');
        expect(init?.headers).not.toHaveProperty('authorization');
        const body = JSON.parse(String(init?.body));
        expect(body.model).toBe('local-model');
        expect(body).not.toHaveProperty('tools');
        return sse([{ choices: [{ delta: { content: '你好' }, finish_reason: 'stop' }] }]);
      });
    const usage = { add: vi.fn(), get: vi.fn(), reset: vi.fn() };
    const service = createServerChatService(async () => access(''), usage as unknown as UsageLedger, fetcher);
    const events: ChatEvent[] = [];
    const reply = await service.stream(request('local-model'), (event) => events.push(event), new AbortController().signal);
    expect(reply).toMatchObject({ answerText: '你好', provider: { id: 'self-hosted', name: '合成服务器', dataRecipient: '127.0.0.1:11434' } });
    expect(events).toContainEqual(expect.objectContaining({ type: 'delta', text: '你好' }));
  });
  it('reports a refused token without contacting chat', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('', { status: 401 }));
    await expect(readServerModels(access(), new AbortController().signal, fetcher)).rejects.toThrow('访问令牌');
    expect(await probeServer(access(), new AbortController().signal, fetcher)).toMatchObject({ reachable: false });
  });
  it('treats a network failure as unreachable', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => { throw TypeError('fetch failed'); });
    expect(await probeServer(access(), new AbortController().signal, fetcher)).toEqual({ reachable: false });
  });
  it('reads the probe catalog only once and releases an interrupted body', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'one-model' }] }));
    expect(await probeServer(access(), new AbortController().signal, fetcher)).toMatchObject({ reachable: true, models: 1 });
    expect(fetcher).toHaveBeenCalledOnce();
    const cancel = vi.fn();
    const controller = new AbortController();
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    const pending = probeServer(access(), controller.signal, fetcher);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('verifies a manually named model through one synthetic completion without requiring a catalog', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions');
      expect(init?.headers).toEqual({ authorization: 'Bearer synthetic-token', 'content-type': 'application/json' });
      expect(init?.redirect).toBe('error');
      expect(JSON.parse(String(init?.body))).toEqual({ model: 'fixed', stream: false, max_tokens: 1,
        messages: [{ role: 'user', content: 'Reply with OK.' }] });
      // One token may contain reasoning only; a complete visible answer is unnecessary.
      return Response.json({ choices: [{ message: { role: 'assistant', content: null, reasoning_content: 'x' }, finish_reason: 'length' }] });
    });
    expect(await verifyServerModels(access('synthetic-token', 'fixed'), new AbortController().signal, fetcher))
      .toMatchObject([{ id: 'fixed' }]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([401, 404])('rejects a manual model endpoint which refuses verification (%s)', async status => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status }));
    await expect(verifyServerModels(access('synthetic-token', 'fixed'), new AbortController().signal, fetcher))
      .rejects.toThrow(status === 401 ? '访问令牌' : '接口或模型');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('rejects an unrelated successful HTTP response and bounds the verification body', async () => {
    for (const body of [{ accepted: true }, { choices: [{ message: {} }] }, { choices: [{ message: { content: 'x'.repeat(65536) } }] }]) {
      const fetcher = vi.fn<typeof fetch>(async () => Response.json(body));
      await expect(verifyServerModels(access('', 'fixed'), new AbortController().signal, fetcher))
        .rejects.toThrow('数据格式无效');
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
  it('cancels a stalled verification body and does not start a cancelled verification', async () => {
    const cancel = vi.fn();
    const fetcher = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({ cancel })));
    const controller = new AbortController();
    const checking = verifyServerModels(access('', 'fixed'), controller.signal, fetcher);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    controller.abort(Error('synthetic cancellation'));
    await expect(checking).rejects.toThrow('synthetic cancellation');
    expect(cancel).toHaveBeenCalledOnce();
    fetcher.mockClear();
    await expect(verifyServerModels(access('', 'fixed'), controller.signal, fetcher)).rejects.toThrow('synthetic cancellation');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('probes streaming speech through its authenticated WebSocket without uploading audio', async () => {
    const server = new WebSocketServer({
      host: '127.0.0.1', port: 0,
      verifyClient: ({ req }) => req.headers.authorization === 'Bearer synthetic-token',
    });
    const messages = vi.fn();
    server.on('connection', (socket) => socket.on('message', messages));
    await once(server, 'listening');
    const speech: ServerAccess = {
      ...access(),
      config: { ...access().config, kind: 'speech', protocol: 'streaming',
        url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` },
    };
    try {
      expect(await probeServer(speech, new AbortController().signal)).toMatchObject({ reachable: true, latencyMs: expect.any(Number) });
      expect(await probeServer({ ...speech, token: 'refused' }, new AbortController().signal)).toEqual({ reachable: false });
      expect(messages).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it.each([401, 403, 407, 429, 502, 504])('does not mark HTTP %i as connected', async status => {
    const fetcher = async () => new Response(null, { status });
    expect((await probeServer(access(), new AbortController().signal, fetcher)).reachable).toBe(false);
  });
  it('checks HTTP transcription reachability without uploading a sentence', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 405 }));
    const speech: ServerAccess = { ...access(), config: { ...access().config, kind: 'speech', protocol: 'sentence' } };
    expect(await probeServer(speech, new AbortController().signal, fetcher)).toMatchObject({ reachable: true });
    expect(fetcher).toHaveBeenCalledWith(speech.config.url + '/audio/transcriptions', expect.objectContaining({ method: 'OPTIONS' }));
    expect(fetcher.mock.calls[0][1]).not.toHaveProperty('body');
  });
});

describe('speech transcription', () => {
  it('uploads one 16 kHz WAV sentence with the configured model', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe('https://asr.example.test/v1/audio/transcriptions');
      const form = init?.body as FormData;
      expect(form.get('model')).toBe('whisper-large');
      const file = form.get('file') as Blob;
      const bytes = new Uint8Array(await file.arrayBuffer());
      expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('RIFF');
      expect(bytes.length).toBe(44 + 1600 * 2);
      return Response.json({ text: ' 合成句子 ' });
    });
    const server = { url: 'https://asr.example.test/v1', token: '', model: 'whisper-large' };
    await expect(transcribeSentence(server, new Float32Array(1600), new AbortController().signal, fetcher))
      .resolves.toBe('合成句子');
  });
  it('encodes clipped PCM16 samples', () => {
    const view = new DataView(wav16k(Float32Array.of(2, -2, 0)).buffer);
    expect([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)]).toEqual([32767, -32767, 0]);
  });
  it('maps refused tokens to a user message', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('', { status: 403 }));
    await expect(transcribeSentence({ url: 'https://asr.example.test', token: 't' }, new Float32Array(1), new AbortController().signal, fetcher))
      .rejects.toThrow('访问令牌');
  });
});

describe('profile servers', () => {
  const setup = (overrides: Partial<ConstructorParameters<typeof ProfileSelfHostedServers>[1]> = {}) => {
    const crypto = encryption();
    const store = new SelfHostedServerStore(root, crypto);
    const ports = {
      chat: vi.fn(),
      models: vi.fn(async () => [{ id: 'model' }]),
      probe: vi.fn(),
      verifySpeech: vi.fn(async () => {}),
      ...overrides,
    };
    return { store, crypto, ports, servers: new ProfileSelfHostedServers(store, ports) };
  };
  const run = (servers: ProfileSelfHostedServers, kind: 'model' | 'speech', draft: unknown, token: string | null) =>
    servers.configure(kind, () => draft, async () => token, vi.fn(), new AbortController().signal);

  it('retains a token only for the same canonical service URL', async () => {
    const { servers, store, ports } = setup();
    const original = { ...modelInput, url: 'https://service.example.test/v1' };
    const id = await store.save(original, 'synthetic-old');
    const equivalent = { ...original, id, url: 'https://SERVICE.example.test:443/v1/' };
    expect(await run(servers, 'model', equivalent, '')).toBe(true);
    expect(ports.models).toHaveBeenCalledWith({ config: { ...original, id }, token: 'synthetic-old' }, expect.any(AbortSignal));
    const previous = await store.read(id);
    const verify = vi.spyOn(ports, 'models').mockClear();
    const save = vi.spyOn(store, 'save');
    for (const url of [
      'https://other.example.test/v1', 'https://service.example.test:8443/v1',
      'https://service.example.test/v2', 'http://service.example.test/v1',
    ]) {
      expect(await run(servers, 'model', { ...original, id, url }, '')).toEqual({ inputError: expect.stringContaining('服务地址已变更') });
    }
    expect(verify).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    await expect(store.save({ ...original, id, url: 'https://other.example.test/v1' }, null)).rejects.toThrow('服务地址已变更');
    expect(await store.read(id)).toEqual(previous);
  });

  it('rejects a WebSocket downgrade and a server of another kind before any verification or write', async () => {
    const { servers, store, ports } = setup();
    const speech = { ...speechInput, protocol: 'streaming' as const, url: 'wss://asr.example.test/v1' };
    const id = await store.save(speech, 'synthetic-old');
    const previous = await store.read(id);
    const save = vi.spyOn(store, 'save');
    expect(await run(servers, 'speech', { ...speech, id, url: 'ws://asr.example.test/v1' }, ''))
      .toEqual({ inputError: expect.stringContaining('服务地址已变更') });
    for (const token of ['', 'synthetic-replacement']) {
      expect(await run(servers, 'model', { ...modelInput, id }, token)).toEqual({ inputError: '服务器配置无效。' });
    }
    expect(ports.models).not.toHaveBeenCalled();
    expect(ports.verifySpeech).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(await store.read(id)).toEqual(previous);
  });

  it('verifies an explicit replacement or an explicitly cleared token at the new destination', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ data: [{ id: 'synthetic-model' }] }));
    const { servers, store } = setup({ models: (access, signal) => verifyServerModels(access, signal, fetcher) });
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'synthetic-old');
    const previous = await store.read(id);
    const next = { ...modelInput, id, url: 'https://other.example.test/v1' };
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await run(servers, 'model', next, 'synthetic-new')).toHaveProperty('inputError');
    expect(await store.read(id)).toEqual(previous);
    expect(await run(servers, 'model', next, 'synthetic-new')).toBe(true);
    expect(await store.read(id)).toEqual({ config: next, token: 'synthetic-new' });
    await servers.clearToken(id, vi.fn());
    const cleared = { ...next, url: 'https://third.example.test/v1' };
    expect(await run(servers, 'model', cleared, '')).toBe(true);
    expect(await store.read(id)).toEqual({ config: cleared, token: '' });
    expect(fetcher.mock.calls.map(([url, init]) => [String(url), new Headers(init?.headers).get('authorization')]))
      .toEqual([[next.url + '/models', 'Bearer synthetic-new'], [next.url + '/models', 'Bearer synthetic-new'],
        [cleared.url + '/models', null]]);
  });

  it('saves only verified servers and keeps the token when an edit leaves it blank', async () => {
    const record = vi.fn();
    const { servers, store, ports } = setup({ captureOperations: () => ({ record }) });
    expect(await run(servers, 'model', modelInput, null)).toBe(false);
    expect(await run(servers, 'model', { ...modelInput, name: '' }, 'token')).toEqual({ inputError: expect.stringContaining('名称') });
    expect(await run(servers, 'speech', modelInput, 'token')).toEqual({ inputError: '服务器配置无效。' });
    expect(await run(servers, 'model', modelInput, 'token')).toBe(true);
    const [saved] = (await store.list()).servers;
    expect(await run(servers, 'model', { ...modelInput, id: saved.id, name: '改名' }, '')).toBe(true);
    expect(ports.models).toHaveBeenLastCalledWith(expect.objectContaining({ token: 'token' }), expect.any(AbortSignal));
    expect(await store.read(saved.id)).toMatchObject({ config: { name: '改名' }, token: 'token' });
    await servers.select(saved.id);
    await servers.select(saved.id);
    await servers.clearToken(saved.id, vi.fn());
    await servers.remove(saved.id, saved.kind);
    expect(record.mock.calls.flat()).toEqual(['validate', 'add', 'validate', 'edit', 'select', 'clear_token', 'remove']
      .map(action => ({ type: 'service_configuration', target: 'ai_server', action, outcome: 'success' })));
  });
  it('validates and saves model proposal settings while rejecting them for speech without verifying', async () => {
    const { servers, store, ports } = setup();
    expect(await run(servers, 'model', { ...modelInput, allowProfileChanges: false }, 'token')).toBe(true);
    const [saved] = (await store.list()).servers;
    expect(saved.allowProfileChanges).toBe(false);
    expect(ports.models).toHaveBeenLastCalledWith(expect.objectContaining({
      config: expect.objectContaining({ allowProfileChanges: false }),
    }), expect.any(AbortSignal));
    expect(await run(servers, 'model', { ...modelInput, id: saved.id, allowProfileChanges: true }, '')).toBe(true);
    expect(await store.read(saved.id)).toMatchObject({ config: { allowProfileChanges: true }, token: 'token' });
    expect(await run(servers, 'speech', { ...speechInput, allowProfileChanges: false }, 'token'))
      .toEqual({ inputError: '服务器配置无效。' });
    expect(ports.verifySpeech).not.toHaveBeenCalled();
    expect((await store.list()).servers).toHaveLength(1);
  });
  it('returns verification failures without saving', async () => {
    const { servers, store } = setup({ models: vi.fn(async () => { throw Error('自建服务器暂时不可用，请检查服务是否运行。'); }) });
    expect(await run(servers, 'model', modelInput, '')).toEqual({ inputError: '自建服务器暂时不可用，请检查服务是否运行。' });
    expect((await store.list()).servers).toEqual([]);
  });
  it('clears only the saved token offline without decrypting it or changing configuration and selection', async () => {
    const invalidateModels = vi.fn();
    const { servers, store, crypto, ports } = setup({
      chat: () => ({ invalidateModels }) as ReturnType<ProfileSelfHostedServers['chat']>,
      models: vi.fn(async () => { throw Error('offline'); }),
      verifySpeech: vi.fn(async () => { throw Error('expired token'); }),
    });
    const model = await store.save(parseSelfHostedServerInput({ ...modelInput, model: 'fixed-model', allowProfileChanges: false }), 'model-token');
    const speech = await store.save(parseSelfHostedServerInput(speechInput), 'speech-token');
    const other = await store.save(parseSelfHostedServerInput({ ...modelInput, name: '其他服务器' }), 'other-token');
    await servers.select(model);
    servers.chat();
    invalidateModels.mockClear();
    const before = await servers.list();
    const check = vi.fn();
    await servers.clearToken(speech, check);
    expect(check).toHaveBeenLastCalledWith('speech');
    expect(invalidateModels).not.toHaveBeenCalled();
    await servers.clearToken(model, check);
    expect(check).toHaveBeenLastCalledWith('model');
    expect(invalidateModels).toHaveBeenCalledOnce();
    expect(ports.models).not.toHaveBeenCalled();
    expect(ports.verifySpeech).not.toHaveBeenCalled();
    expect(crypto.decrypt).not.toHaveBeenCalled();
    expect(await servers.list()).toEqual({ ...before, servers: before.servers.map(server =>
      server.id === other ? server : { ...server, hasToken: false }) });
    expect(servers.selectedId).toBe(model);
    expect(await store.read(model)).toMatchObject({ token: '' });
    expect(await store.read(speech)).toMatchObject({ token: '' });
    expect(await store.read(other)).toMatchObject({ token: 'other-token' });
  });
  it('rechecks permission after metadata lookup and serializes token removal with other mutations', async () => {
    const { servers, store } = setup();
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'token');
    const saved = await store.list();
    const lookup = Promise.withResolvers<typeof saved>();
    vi.spyOn(store, 'list').mockImplementationOnce(() => lookup.promise);
    const save = vi.spyOn(store, 'save');
    const check = vi.fn(() => { throw Error('permission changed'); });
    const clearing = servers.clearToken(id, check);
    expect(servers.busy()).toBe(true);
    expect(check).not.toHaveBeenCalled();
    await expect(servers.remove(id)).rejects.toThrow('服务器操作正在进行');
    lookup.resolve(saved);
    await expect(clearing).rejects.toThrow('permission changed');
    expect(save).not.toHaveBeenCalled();
    expect(await store.read(id)).toMatchObject({ token: 'token' });
    expect(servers.busy()).toBe(false);
    await expect(servers.clearToken('99999999-2222-4333-8444-555555555555', vi.fn())).rejects.toThrow('已被移除');
  });
  it('does not write a cleared token when the profile closes during encryption', async () => {
    const { servers, store, crypto } = setup();
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'token');
    const file = path.join(root, 'auth-data', 'self-hosted.json');
    const original = await readFile(file, 'utf8');
    const encrypting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    crypto.encrypt.mockImplementationOnce(async (value) => {
      encrypting.resolve();
      await release.promise;
      return Buffer.from(value).reverse();
    });
    const clearing = servers.clearToken(id, vi.fn());
    const cancelled = expect(clearing).rejects.toThrow();
    await encrypting.promise;
    const closing = servers.dispose();
    release.resolve();
    await cancelled;
    await closing;
    expect(await readFile(file, 'utf8')).toBe(original);
  });
  it('does not persist a manual model whose real verification port rejects its token', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
    const { servers, store } = setup({ models: (access, signal) => verifyServerModels(access, signal, fetcher) });
    expect(await run(servers, 'model', { ...modelInput, model: 'fixed' }, 'refused-token'))
      .toEqual({ inputError: expect.stringContaining('访问令牌') });
    expect(fetcher).toHaveBeenCalledOnce();
    expect((await store.list()).servers).toEqual([]);
  });
  it('verifies speech servers through their protocol and returns their access', async () => {
    const { servers, ports } = setup();
    const streaming = { ...speechInput, protocol: 'streaming', url: 'ws://127.0.0.1:10095' } as const;
    expect(await run(servers, 'speech', { ...streaming, url: speechInput.url }, '')).toEqual({ inputError: '实时流式须使用 ws 或 wss 地址。' });
    expect(await run(servers, 'speech', streaming, '')).toBe(true);
    expect(ports.verifySpeech).toHaveBeenLastCalledWith(
      { protocol: 'funasr', url: streaming.url, token: '', name: '合成语音' }, expect.any(AbortSignal));
    expect(await run(servers, 'speech', speechInput, 'token')).toBe(true);
    expect(ports.verifySpeech).toHaveBeenLastCalledWith(
      { protocol: 'sentence', url: speechInput.url, token: 'token', name: '合成语音' }, expect.any(AbortSignal));
    const saved = (await servers.list()).servers.find((server) => server.protocol === 'sentence')!;
    expect(await servers.speech(saved.id)).toEqual({ protocol: 'sentence', url: speechInput.url, token: 'token', name: '合成语音' });
  });
  it('binds chat and title requests to the server address without exposing its URL', async () => {
    const { servers, store, ports } = setup();
    await run(servers, 'model', modelInput, '');
    const [saved] = (await servers.list()).servers;
    await servers.select(saved.id);
    const original = servers.destination;
    expect(original).not.toContain(saved.url);
    const next = { ...modelInput, id: saved.id, url: 'https://other.example.test/v1' };
    expect(await run(servers, 'model', next, 'synthetic-new')).toBe(true);
    expect(servers.destination).not.toBe(original);
    const reopened = new ProfileSelfHostedServers(store, ports);
    await reopened.session();
    expect(reopened.destination).toBe(servers.destination);
  });
  it('creates a session for the selected model server only', async () => {
    const { servers } = setup();
    expect(await servers.session()).toBeNull();
    await run(servers, 'model', modelInput, '');
    const [saved] = (await servers.list()).servers;
    await servers.select(saved.id);
    expect(servers.selectedId).toBe(saved.id);
    expect(await servers.session()).toMatchObject({ mode: 'self-hosted', user: { id: saved.id, name: '合成服务器' } });
  });
  it('rereads a late list after selecting another server without invalidating a legitimate catalog twice', async () => {
    const invalidateModels = vi.fn();
    const { servers, store } = setup({ chat: () => ({ invalidateModels }) as ReturnType<ProfileSelfHostedServers['chat']> });
    const first = await store.save(parseSelfHostedServerInput(modelInput), 'first-token');
    const second = await store.save(parseSelfHostedServerInput({ ...modelInput, name: '其他服务器' }), 'second-token');
    await servers.select(first);
    servers.chat();
    const snapshot = await store.list();
    const pending = Promise.withResolvers<typeof snapshot>();
    const list = vi.spyOn(store, 'list').mockImplementationOnce(() => pending.promise);
    const loading = servers.list();
    await servers.select(second);
    pending.resolve(snapshot);
    expect((await loading).selected).toBe(second);
    expect(servers.selectedId).toBe(second);
    expect(list).toHaveBeenCalledTimes(2);
    expect(invalidateModels).toHaveBeenCalledOnce();
    await servers.clearToken(second, vi.fn());
    expect(invalidateModels).toHaveBeenCalledTimes(2);
  });
  it('cannot restore a removed selection from a late list, including reads begun during the removal', async () => {
    const { servers, store } = setup();
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'token');
    await servers.select(id);
    const snapshot = await store.list();
    const removing = Promise.withResolvers<void>();
    const originalRemove = store.remove.bind(store);
    vi.spyOn(store, 'remove').mockImplementationOnce(async value => {
      await removing.promise;
      return originalRemove(value);
    });
    const removal = servers.remove(id);
    const pending = Promise.withResolvers<typeof snapshot>();
    const list = vi.spyOn(store, 'list').mockImplementationOnce(() => pending.promise);
    const loading = servers.list();
    removing.resolve();
    await removal;
    pending.resolve(snapshot);
    expect(await loading).toEqual({ selected: null, servers: [] });
    expect(servers.selectedId).toBeNull();
    expect(list).toHaveBeenCalledTimes(2);
  });
  it('does not publish a late selection read after profile disposal', async () => {
    const { servers, store } = setup();
    const id = await store.save(parseSelfHostedServerInput(modelInput), 'token');
    await servers.select(id);
    const snapshot = await store.list();
    const pending = Promise.withResolvers<typeof snapshot>();
    vi.spyOn(store, 'list').mockImplementationOnce(() => pending.promise);
    const loading = servers.list();
    const cancelled = expect(loading).rejects.toThrow();
    await servers.dispose();
    pending.resolve({ ...snapshot, selected: null });
    await cancelled;
    expect(servers.selectedId).toBe(id);
  });
  it('reuses discovery for the first expanded status after activation, then probes on refresh', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'first' }] }));
    const { servers } = setup({
      chat: access => createServerChatService(access, {} as UsageLedger, fetcher),
      probe: (access, signal) => probeServer(access, signal, fetcher),
    });
    await run(servers, 'model', modelInput, '');
    const [active] = (await servers.list()).servers;
    await servers.select(active.id);
    await servers.chat().models();
    expect(await servers.status(active.id)).toMatchObject({ reachable: true, models: 1 });
    expect(fetcher).toHaveBeenCalledOnce();
    fetcher.mockResolvedValueOnce(new Response(null, { status: 502 }));
    expect((await servers.status(active.id)).reachable).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('keeps an active LLM answer alive while unrelated servers are saved and removed', async () => {
    const response = Promise.withResolvers<Response>();
    let requestSignal: AbortSignal | undefined;
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'live-model' }] });
      requestSignal = init?.signal as AbortSignal;
      return response.promise;
    });
    const ledger = { add: vi.fn(), get: vi.fn(), reset: vi.fn() } as unknown as UsageLedger;
    const { servers } = setup({ chat: access => createServerChatService(access, ledger, fetcher) });
    await run(servers, 'model', modelInput, '');
    const [active] = (await servers.list()).servers;
    await servers.select(active.id);
    const loading = servers.chat().stream(request('live-model'), () => {}, new AbortController().signal);
    void loading.catch(() => {});
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    await run(servers, 'speech', speechInput, '');
    await run(servers, 'model', { ...modelInput, name: '其他模型服务器' }, '');
    const others = (await servers.list()).servers.filter(server => server.id !== active.id);
    for (const other of others) {
      const { hasToken: _hasToken, ...input } = other;
      await run(servers, other.kind, { ...input, name: other.name + '编辑' }, '');
      await servers.remove(other.id);
    }
    await servers.select(active.id);
    expect(requestSignal!.aborted).toBe(false);
    response.resolve(sse([{ choices: [{ delta: { content: '仍在回答' }, finish_reason: 'stop' }] }]));
    await expect(loading).resolves.toMatchObject({ answerText: '仍在回答' });
    await servers.dispose();
  });
  it('still invalidates models when the selected model server is edited or removed', async () => {
    const invalidateModels = vi.fn();
    const { servers } = setup({ chat: () => ({ invalidateModels }) as ReturnType<ProfileSelfHostedServers['chat']> });
    servers.chat();
    await run(servers, 'model', modelInput, '');
    const [active] = (await servers.list()).servers;
    await servers.select(active.id);
    invalidateModels.mockClear();
    await run(servers, 'model', { ...modelInput, id: active.id, model: 'new-model' }, '');
    expect(invalidateModels).toHaveBeenCalledOnce();
    await servers.remove(active.id);
    expect(invalidateModels).toHaveBeenCalledTimes(2);
  });
});
