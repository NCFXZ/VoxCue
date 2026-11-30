import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { getEventListeners } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import type { SpeechServerAccess } from '../../electron/contracts/speech';
import { defaultSpeechApiModel, isSpeechApiModel, speechApiCredentialIds, speechApiModels, speechApiProviderIds, speechApiProviders } from '../../electron/contracts/speechApi';
import { localSpeechOptions, speechSelection } from '../../electron/contracts/speechSettings';
import { openRemoteStream, pcm16, verifyRemoteSpeech } from '../../electron/backend/speech/remote';
import { validateSpeech } from '../../electron/backend/speech/validation';
import { ApiCredentialStore } from '../../electron/backend/api/credentials';
import { ProfileSpeechApiKeys } from '../../electron/application/speechApiKeys';

let server: WebSocketServer;
let url: string;
const upgrades: IncomingMessage[] = [];
async function listen(onConnection: (socket: WebSocket) => void, verifyClient?: (request: IncomingMessage) => boolean) {
  server = new WebSocketServer({
    host: '127.0.0.1', port: 0,
    verifyClient: (info, done) => {
      upgrades.push(info.req);
      if (verifyClient && !verifyClient(info.req)) done(false, 401);
      else done(true);
    },
  });
  await new Promise((resolve) => server.once('listening', resolve));
  server.on('connection', onConnection);
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  upgrades.length = 0;
  await new Promise((resolve) => server?.close(resolve));
});
const access = (protocol: SpeechServerAccess['protocol'], extra: Partial<SpeechServerAccess> = {}): SpeechServerAccess =>
  ({ protocol, url, token: 'synthetic-key', name: '合成', ...extra });
const tone = () => Float32Array.from({ length: 4000 }, (_, i) => Math.sin(i / 8) * 0.2);

describe('FunASR 2pass stream', () => {
  it('sends its configuration, PCM16 audio and end marker and merges online and offline text', async () => {
    const received: { json: any[]; bytes: number } = { json: [], bytes: 0 };
    await listen((socket) => socket.on('message', (data, binary) => {
      if (binary) {
        received.bytes += (data as Buffer).length;
        return;
      }
      const message = JSON.parse(String(data));
      received.json.push(message);
      if (message.is_speaking === false) {
        socket.send(JSON.stringify({ mode: '2pass-online', text: '你好', is_final: false }));
        socket.send(JSON.stringify({ mode: '2pass-online', text: '世界', is_final: false }));
        socket.send(JSON.stringify({ mode: '2pass-offline', text: '你好，世界。', is_final: true }));
      }
    }));
    const partials: string[] = [];
    const stream = openRemoteStream(access('funasr', { token: '' }), (text) => partials.push(text), new AbortController().signal);
    stream.push(tone());
    await expect(stream.finish()).resolves.toBe('你好，世界。');
    expect(received.json[0]).toMatchObject({ mode: '2pass', wav_format: 'pcm', audio_fs: 16000, is_speaking: true, chunk_size: [5, 10, 5] });
    expect(received.json.at(-1)).toEqual({ is_speaking: false });
    expect(received.bytes).toBe(8000);
    expect(partials).toEqual(['你好', '你好世界', '你好，世界。']);
    expect(upgrades[0].headers.authorization).toBeUndefined();
  });
  it('treats a closed connection after the end marker as the end of the sentence', async () => {
    await listen((socket) => socket.on('message', (data, binary) => {
      if (!binary && JSON.parse(String(data)).is_speaking === false) {
        socket.send(JSON.stringify({ mode: '2pass-offline', text: '收到' }));
        socket.close();
      }
    }));
    const stream = openRemoteStream(access('funasr'), () => {}, new AbortController().signal);
    stream.push(tone());
    await expect(stream.finish()).resolves.toBe('收到');
    expect(upgrades[0].headers.authorization).toBe('Bearer synthetic-key');
  });
  it('keeps online final flags and earlier offline segments open until the local sentence ends', async () => {
    let audio = 0;
    let receivedSegment!: () => void;
    const segment = new Promise<void>((resolve) => { receivedSegment = resolve; });
    await listen((socket) => socket.on('message', (data, binary) => {
      if (binary) {
        audio += (data as Buffer).length;
        return;
      }
      if (JSON.parse(String(data)).is_speaking === true) {
        socket.send(JSON.stringify({ mode: '2pass-online', text: '前', is_final: true }));
        socket.send(JSON.stringify({ mode: '2pass-offline', text: '前半', is_final: true }));
      } else socket.send(JSON.stringify({ mode: '2pass-offline', text: '后半', is_final: true }));
    }));
    const stream = openRemoteStream(access('funasr'), (text) => {
      if (text === '前半') receivedSegment();
    }, new AbortController().signal);
    stream.push(tone());
    await segment;
    // An offline segment before finish must not arm the compatibility idle timer.
    await new Promise((resolve) => setTimeout(resolve, 1250));
    stream.push(tone());
    await expect(stream.finish()).resolves.toBe('前半后半');
    expect(audio).toBe(16000);
  });
  it.each([false, true])('rejects disconnects without a final offline result (abnormal=%s)', async (abnormal) => {
    await listen((socket) => socket.on('message', (data, binary) => {
      if (!binary && JSON.parse(String(data)).is_speaking === false) {
        if (abnormal) socket.terminate();
        else socket.close();
      }
    }));
    const stream = openRemoteStream(access('funasr'), () => {}, new AbortController().signal);
    stream.push(tone());
    await expect(stream.finish()).rejects.toThrow('提前断开');
  });
  it('waits for an unmarked offline correction after finish', async () => {
    await listen((socket) => socket.on('message', (data, binary) => {
      if (!binary && JSON.parse(String(data)).is_speaking === false) {
        socket.send(JSON.stringify({ mode: '2pass-online', text: '草稿', is_final: true }));
        setTimeout(() => socket.send(JSON.stringify({ mode: '2pass-offline', text: '修正' })), 20);
      }
    }));
    const stream = openRemoteStream(access('funasr'), () => {}, new AbortController().signal);
    stream.push(tone());
    await expect(stream.finish()).resolves.toBe('修正');
  });
  it('completes earlier offline results on the mode-less terminal acknowledgement after finish', async () => {
    const offline = Promise.withResolvers<void>();
    const endMarker = Promise.withResolvers<WebSocket>();
    const partials: string[] = [];
    let bytes = 0;
    await listen(socket => socket.on('message', (data, binary) => {
      if (binary) {
        if (bytes === 0) socket.send(JSON.stringify({ mode: '2pass-offline', text: '已经完成的句子。', is_final: false }));
        bytes += (data as Buffer).length;
      } else if (JSON.parse(String(data)).is_speaking === false) endMarker.resolve(socket);
    }));
    const stream = openRemoteStream(access('funasr'), text => {
      partials.push(text);
      if (text === '已经完成的句子。') offline.resolve();
    }, new AbortController().signal);
    try {
      stream.push(tone());
      await offline.promise;
      stream.push(tone());
      const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(Error('terminal ACK was ignored')), 500));
      let settled = false;
      const result = stream.finish().then(text => { settled = true; return text; });
      const socket = await Promise.race([endMarker.promise, timeout]);
      expect(bytes).toBe(16000);
      expect(settled).toBe(false);
      socket.send(JSON.stringify({ is_final: true, text: '', wav_name: 'voxcue' }));
      await expect(Promise.race([result, timeout])).resolves.toBe('已经完成的句子。');
      expect(partials).toEqual(['已经完成的句子。']);
    } finally { stream.abort(); }
  });
  it('accepts an explicitly acknowledged empty sentence without promoting an online draft', async () => {
    let draft = false;
    await listen(socket => socket.on('message', (data, binary) => {
      if (binary) return;
      const message = JSON.parse(String(data));
      if (message.is_speaking === false) {
        if (draft) socket.send(JSON.stringify({ mode: '2pass-online', text: '未确认草稿', is_final: true }));
        socket.send(JSON.stringify({ is_final: true, text: '' }));
        if (draft) setTimeout(() => socket.send(JSON.stringify({ mode: '2pass-offline', text: '最终修正', is_final: true })), 20);
      }
    }));
    const empty = openRemoteStream(access('funasr'), () => {}, new AbortController().signal);
    try {
      const timeout = new Promise<never>((_resolve, reject) => setTimeout(() => reject(Error('empty terminal ACK was ignored')), 500));
      await expect(Promise.race([empty.finish(), timeout])).resolves.toBe('');
    } finally { empty.abort(); }
    draft = true;
    const stream = openRemoteStream(access('funasr'), () => {}, new AbortController().signal);
    stream.push(tone());
    await expect(stream.finish()).resolves.toBe('最终修正');
  });
  it('releases the shared abort signal after successful, failed and cancelled sentences', async () => {
    let rejectSentence = false;
    await listen((socket) => socket.on('message', (data, binary) => {
      if (!binary && JSON.parse(String(data)).is_speaking === false) {
        if (rejectSentence) socket.terminate();
        else socket.send(JSON.stringify({ mode: '2pass-offline', text: '完成', is_final: true }));
      }
    }));
    const controller = new AbortController();
    for (let index = 0; index < 12; index++) {
      const stream = openRemoteStream(access('funasr'), () => {}, controller.signal);
      await expect(stream.finish()).resolves.toBe('完成');
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    }
    rejectSentence = true;
    const failed = openRemoteStream(access('funasr'), () => {}, controller.signal);
    await expect(failed.finish()).rejects.toThrow('提前断开');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    const cancelled = openRemoteStream(access('funasr'), () => {}, controller.signal);
    controller.abort();
    await expect(cancelled.finish()).rejects.toThrow('已取消');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('Model Studio stream', () => {
  it('waits for task-started, streams audio and joins finished sentences', async () => {
    const actions: string[] = [];
    let audio = 0;
    let model = '';
    await listen((socket) => socket.on('message', (data, binary) => {
      if (binary) {
        audio += (data as Buffer).length;
        return;
      }
      const message = JSON.parse(String(data));
      actions.push(message.header.action);
      const header = { task_id: message.header.task_id, attributes: {} };
      if (message.header.action === 'run-task') {
        model = message.payload.model;
        expect(message.payload).toMatchObject({ task_group: 'audio', task: 'asr', function: 'recognition', parameters: { format: 'pcm', sample_rate: 16000 } });
        setTimeout(() => socket.send(JSON.stringify({ header: { ...header, event: 'task-started' }, payload: {} })), 20);
      } else {
        const sentence = (text: string, end: boolean) => JSON.stringify({ header: { ...header, event: 'result-generated' },
          payload: { output: { sentence: { begin_time: 0, end_time: null, text, heartbeat: false, sentence_end: end } } } });
        socket.send(sentence('第一', false));
        socket.send(sentence('第一句。', true));
        socket.send(sentence('第二句。', true));
        socket.send(JSON.stringify({ header: { ...header, event: 'task-finished' }, payload: { output: {} } }));
      }
    }));
    const partials: string[] = [];
    const stream = openRemoteStream(access('dashscope', { model: 'fun-asr-realtime' }), (text) => partials.push(text), new AbortController().signal);
    stream.push(tone());
    await expect(stream.finish()).resolves.toBe('第一句。第二句。');
    expect(actions).toEqual(['run-task', 'finish-task']);
    expect(model).toBe('fun-asr-realtime');
    expect(audio).toBe(8000);
    expect(partials).toEqual(['第一', '第一句。', '第一句。第二句。']);
    expect(upgrades[0].headers.authorization).toBe('bearer synthetic-key');
  });
  it('reports only the error code of a failed task', async () => {
    await listen((socket) => socket.on('message', (data, binary) => {
      if (binary) return;
      const message = JSON.parse(String(data));
      socket.send(JSON.stringify({
        header: { task_id: message.header.task_id, event: 'task-failed', error_code: 'InvalidParameter', error_message: 'echoes private input' },
        payload: {},
      }));
    }));
    const stream = openRemoteStream(access('dashscope', { model: 'fun-asr-realtime' }), () => {}, new AbortController().signal);
    await expect(stream.finish()).rejects.toThrow('阿里云百炼语音识别失败（InvalidParameter）。');
  });
  it('maps a refused handshake to a credential message', async () => {
    await listen(() => {}, () => false);
    const stream = openRemoteStream(access('dashscope', { model: 'fun-asr-realtime' }), () => {}, new AbortController().signal);
    await expect(stream.finish()).rejects.toMatchObject({ speechFailure:'auth' });
    await expect(verifyRemoteSpeech(access('dashscope', { model: 'fun-asr-realtime' }), new AbortController().signal))
      .rejects.toThrow('未接受密钥');
  });
});

describe('Volcengine stream', () => {
  const response = (type: number, flags: number, body: object | null, code?: number) => {
    const header = Buffer.from([0x11, (type << 4) | flags, 0x11, 0x00]);
    const parts = [header];
    if (flags & 1) parts.push(Buffer.from([0, 0, 0, 1]));
    if (code !== undefined) {
      const value = Buffer.alloc(4);
      value.writeUInt32BE(code);
      parts.push(value);
    }
    const payload = body ? gzipSync(Buffer.from(JSON.stringify(body))) : Buffer.alloc(0);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(payload.length);
    parts.push(size, payload);
    return Buffer.concat(parts);
  };
  it('frames a gzip JSON request and gzip audio, and finishes on the last response', async () => {
    const frames: { type: number; flags: number; payload: Buffer }[] = [];
    await listen((socket) => socket.on('message', (data) => {
      const frame = data as Buffer;
      const size = frame.readUInt32BE(4);
      frames.push({ type: frame[1] >> 4, flags: frame[1] & 0x0f, payload: gunzipSync(frame.subarray(8, 8 + size)) });
      if (frames.length === 2) socket.send(response(0b1001, 0b0001, { result: { text: '你好' } }));
      if ((frame[1] & 0x0f) === 0b0010) socket.send(response(0b1001, 0b0011, { result: { text: '你好世界' } }));
    }));
    const partials: string[] = [];
    const stream = openRemoteStream(access('volcengine', { model: 'volc.seedasr.sauc.duration' }), (text) => partials.push(text), new AbortController().signal);
    stream.push(Float32Array.from({ length: 4800 }, () => 0.1));
    await expect(stream.finish()).resolves.toBe('你好世界');
    expect(frames[0]).toMatchObject({ type: 0b0001, flags: 0 });
    expect(JSON.parse(String(frames[0].payload))).toMatchObject({ audio: { format: 'pcm', rate: 16000, bits: 16, channel: 1 }, request: { model_name: 'bigmodel' } });
    expect(frames.slice(1).map(({ type, flags }) => [type, flags])).toEqual([[0b0010, 0], [0b0010, 0b0010]]);
    expect(Buffer.concat(frames.slice(1).map((frame) => frame.payload))).toEqual(pcm16(Float32Array.from({ length: 4800 }, () => 0.1)));
    expect(partials).toEqual(['你好', '你好世界']);
    expect(upgrades[0].headers['x-api-key']).toBe('synthetic-key');
    expect(upgrades[0].headers['x-api-request-id']).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    expect(upgrades[0].headers['x-api-connect-id']).toBe(upgrades[0].headers['x-api-request-id']);
    expect(upgrades[0].headers['x-api-resource-id']).toBe('volc.seedasr.sauc.duration');
  });
  it('gives each recognition session a distinct request UUID while retaining the compatible connect header', async () => {
    await listen(socket => socket.on('message', data => {
      if (((data as Buffer)[1] & 0x0f) === 0b0010)
        socket.send(response(0b1001, 0b0010, { result: { text: '' } }));
    }));
    for (let index = 0; index < 2; index++) {
      const stream = openRemoteStream(access('volcengine'), () => {}, new AbortController().signal);
      await expect(stream.finish()).resolves.toBe('');
    }
    const ids = upgrades.map(request => request.headers['x-api-request-id']);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const request of upgrades) {
      expect(request.headers['x-api-request-id']).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      expect(request.headers['x-api-connect-id']).toBe(request.headers['x-api-request-id']);
    }
  });
  it('accepts an empty-audio error when only checking a key', async () => {
    await listen((socket) => socket.on('message', () => socket.send(response(0b1111, 0, null, 45000002))));
    await expect(verifyRemoteSpeech(access('volcengine', { model: 'volc.seedasr.sauc.duration' }), new AbortController().signal))
      .resolves.toBeUndefined();
  });
});

describe('speech API selection and keys', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-speech-keys-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  it('advertises live OpenAI transcription without changing the other provider models', () => {
    expect(speechApiProviders.openai).toMatchObject({
      protocol: 'openai', url: 'wss://api.openai.com/v1/realtime?intent=transcription',
      models: [{ id: 'gpt-live-transcribe', label: 'gpt-live-transcribe' }],
    });
    expect(defaultSpeechApiModel('openai')).toBe('gpt-live-transcribe');
    expect(speechApiProviders.openai.models).toHaveLength(1);
    expect(isSpeechApiModel('openai', 'gpt-transcribe')).toBe(false);
    expect(isSpeechApiModel('openai', 'gpt-4o-mini-transcribe')).toBe(false);
    expect(speechApiProviders.aliyun.models.map(model => model.id)).toEqual(['fun-asr-realtime', 'paraformer-realtime-v2']);
    expect(speechApiProviders.volcengine.models.map(model => model.id)).toEqual(['volc.seedasr.sauc.duration', 'volc.bigasr.sauc.duration']);
  });
  it.each(['gpt-transcribe', 'gpt-4o-mini-transcribe', 'gpt-live-transcribe'])(
    'normalizes OpenAI %s at the speech request boundary without changing the provider', model => {
      expect(validateSpeech({ op: 'start', options: { sources: ['system'], speechModel: 'api',
        speechProvider: 'openai', speechApiModel: model } })).toEqual({ op: 'start', options: {
        sources: ['system'], speechModel: 'api', speechProvider: 'openai', speechApiModel: 'gpt-live-transcribe',
      } });
      expect(() => validateSpeech({ op: 'start', options: { sources: ['system'], speechModel: 'api',
        speechProvider: 'aliyun', speechApiModel: model } })).toThrow('Invalid speech API');
    },
  );
  it('accepts a cloud provider only with one of its models', () => {
    const start = (options: object) => validateSpeech({ op: 'start', options: { sources: ['system'], ...options } });
    expect(start({ speechModel: 'api', speechProvider: 'aliyun', speechApiModel: 'fun-asr-realtime' }))
      .toMatchObject({ options: { speechProvider: 'aliyun', speechApiModel: 'fun-asr-realtime' } });
    expect(() => start({ speechModel: 'api', speechProvider: 'aliyun', speechApiModel: 'gpt-transcribe' })).toThrow('Invalid speech API');
    expect(() => start({ speechModel: 'api', speechProvider: 'other', speechApiModel: 'x' })).toThrow('Invalid speech API');
    expect(() => start({ speechModel: 'api', speechProvider: 'openai', speechApiModel: 'unknown-model' })).toThrow('Invalid speech API');
    expect(() => start({ speechModel: 'paraformer', speechProvider: 'aliyun' })).toThrow('Invalid speech API');
  });
  it('validates the Ali region and keeps it in the selected recognizer identity', () => {
    const start = (region?: unknown, model = 'fun-asr-realtime') => validateSpeech({ op: 'start', options: {
      sources: ['system'], speechModel: 'api', speechProvider: 'aliyun', speechApiModel: model,
      ...(region === undefined ? {} : { speechApiRegion: region }),
    } });
    expect(start()).toMatchObject({ options: { speechApiRegion: 'beijing' } });
    expect(start('beijing', 'paraformer-realtime-v2')).toMatchObject({ options: { speechApiRegion: 'beijing' } });
    expect(start('singapore')).toMatchObject({ options: { speechApiRegion: 'singapore' } });
    expect(speechApiModels('aliyun', 'singapore').map(model => model.id)).toEqual(['fun-asr-realtime']);
    expect(() => start('singapore', 'paraformer-realtime-v2')).toThrow('Invalid speech API');
    for (const region of ['unknown', null, {}, 1]) expect(() => start(region)).toThrow('Invalid speech API region');
    for (const options of [
      { speechModel: 'paraformer', speechApiRegion: 'beijing' },
      { speechModel: 'api', speechProvider: 'openai', speechApiModel: 'gpt-live-transcribe', speechApiRegion: 'beijing' },
      { speechModel: 'api', speechProvider: 'volcengine', speechApiModel: 'volc.bigasr.sauc.duration', speechApiRegion: 'singapore' },
    ]) expect(() => validateSpeech({ op: 'start', options: { sources: ['system'], ...options } })).toThrow('Invalid speech API region');
    const options = { sources: ['system' as const], speechModel: 'api' as const, speechProvider: 'aliyun' as const,
      speechApiModel: 'fun-asr-realtime', speechApiRegion: 'singapore' as const };
    expect(speechSelection(options)).toMatchObject({ speechApiRegion: 'singapore' });
    expect(speechSelection({ ...options, speechApiRegion: undefined })).toMatchObject({ speechApiRegion: 'beijing' });
    expect(localSpeechOptions(options)).not.toHaveProperty('speechApiRegion');
  });
  it('keeps the legacy Beijing key and a Singapore key encrypted under separate destinations', async () => {
    const decrypt = vi.fn((value: Buffer) => Buffer.from(value).reverse().toString());
    const store = new ApiCredentialStore(root, { encrypt: (value: string) => Buffer.from(value).reverse(), decrypt },
      { folder: 'speech-api-keys', providers: speechApiCredentialIds });
    await store.save('aliyun', { key: 'synthetic-beijing-key' });
    const verify = vi.fn(async () => {}), keys = new ProfileSpeechApiKeys(store, { verify });
    try {
      expect(await keys.list()).toEqual(['aliyun']);
      expect(await keys.list('singapore')).toEqual([]);
      expect(decrypt).not.toHaveBeenCalled();
      await expect(keys.access('aliyun', 'fun-asr-realtime', 'singapore')).rejects.toThrow('请先在设置中添加');
      await expect(keys.access('aliyun', 'paraformer-realtime-v2')).resolves.toMatchObject({
        url: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference', token: 'synthetic-beijing-key',
      });
      await expect(keys.configure('aliyun', async () => 'synthetic-singapore-key', vi.fn(), new AbortController().signal, 'singapore')).resolves.toBe(true);
      expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({ protocol: 'dashscope',
        url: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference', model: 'fun-asr-realtime', token: 'synthetic-singapore-key' }), expect.any(AbortSignal));
      await expect(keys.access('aliyun', 'fun-asr-realtime', 'singapore')).resolves.toMatchObject({
        url: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference', token: 'synthetic-singapore-key',
      });
      await expect(keys.access('aliyun', 'paraformer-realtime-v2', 'singapore')).rejects.toThrow('不可用');
      expect(await store.read('aliyun')).toEqual({ key: 'synthetic-beijing-key' });
      expect(await store.read('aliyun-singapore')).toEqual({ key: 'synthetic-singapore-key' });
      await keys.remove('aliyun');
      expect(await keys.list()).toEqual([]);
      expect(await keys.list('singapore')).toEqual(['aliyun']);
      await expect(keys.access('aliyun', 'fun-asr-realtime')).rejects.toThrow('请先在设置中添加');
      await expect(keys.access('aliyun', 'fun-asr-realtime', 'singapore')).resolves.toMatchObject({ token: 'synthetic-singapore-key' });
      await keys.remove('aliyun', 'singapore');
      expect(await keys.list('singapore')).toEqual([]);
    } finally { await keys.dispose(); }
  });
  it('reuses the saved OpenAI key with canonical access for both known legacy models', async () => {
    const encryption = { encrypt: (value: string) => Buffer.from(value).reverse(),
      decrypt: (value: Buffer) => Buffer.from(value).reverse().toString() };
    const store = new ApiCredentialStore(root, encryption, { folder: 'speech-api-keys', providers: speechApiProviderIds });
    const save = vi.spyOn(store, 'save'), verify = vi.fn(async () => {});
    const keys = new ProfileSpeechApiKeys(store, { verify });
    try {
      await expect(keys.configure('openai', async () => 'synthetic-openai-key', vi.fn(), new AbortController().signal)).resolves.toBe(true);
      expect(verify).toHaveBeenCalledWith({ protocol: 'openai', url: 'wss://api.openai.com/v1/realtime?intent=transcription',
        model: 'gpt-live-transcribe', token: 'synthetic-openai-key', name: 'OpenAI API' }, expect.any(AbortSignal));
      for (const model of ['gpt-transcribe', 'gpt-4o-mini-transcribe', 'gpt-live-transcribe'])
        await expect(keys.access('openai', model)).resolves.toMatchObject({ protocol: 'openai',
          model: 'gpt-live-transcribe', token: 'synthetic-openai-key' });
      await expect(keys.access('openai', 'unknown-model')).rejects.toThrow('不可用');
      expect(await keys.list()).toEqual(['openai']);
      expect(save).toHaveBeenCalledTimes(1);
    } finally { await keys.dispose(); }
  });
  it('saves only verified keys in their own folder and builds per-provider access', async () => {
    const encryption = {
      encrypt: (value: string) => Buffer.from(value).reverse(),
      decrypt: (value: Buffer) => Buffer.from(value).reverse().toString(),
    };
    const store = new ApiCredentialStore(root, encryption, { folder: 'speech-api-keys', providers: speechApiProviderIds });
    const verify = vi.fn(async () => {});
    const keys = new ProfileSpeechApiKeys(store, { verify });
    const run = (key: string | null) => keys.configure('volcengine', async () => key, vi.fn(), new AbortController().signal);
    expect(await run(null)).toBe(false);
    expect(await run('bad key')).toEqual({ inputError: 'API 密钥格式无效。' });
    verify.mockRejectedValue(Error('语音服务未接受密钥或令牌，请检查后重试。'));
    expect(await run('synthetic-key')).toEqual({ inputError: '语音服务未接受密钥或令牌，请检查后重试。' });
    expect(await keys.list()).toEqual([]);
    verify.mockReset().mockResolvedValue(undefined);
    expect(await run('synthetic-key')).toBe(true);
    expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({ protocol: 'volcengine', model: 'volc.seedasr.sauc.duration' }), expect.any(AbortSignal));
    expect(await keys.list()).toEqual(['volcengine']);
    await expect(keys.access('volcengine', 'volc.bigasr.sauc.duration')).resolves.toMatchObject({
      protocol: 'volcengine', url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async', token: 'synthetic-key',
    });
    await expect(keys.access('volcengine', 'gpt-transcribe')).rejects.toThrow('不可用');
    await expect(keys.access('aliyun', 'fun-asr-realtime')).rejects.toThrow('请先在设置中添加');
    await keys.remove('volcengine');
    expect(await keys.list()).toEqual([]);
  });
});
