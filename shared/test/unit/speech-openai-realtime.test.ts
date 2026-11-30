import { afterEach, describe, expect, it, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';
import { openRemoteStream, verifyRemoteSpeech, type RemoteStream } from '../../electron/backend/speech/remote';
import type { SpeechServerAccess, SpeechTransferSample } from '../../electron/contracts/speech';

// Public protocol: https://developers.openai.com/api/docs/guides/realtime-transcription.md
// Every packet and audio sample belongs to this local synthetic server.
let server: WebSocketServer | undefined;
const requests: IncomingMessage[] = [];
const streams: RemoteStream[] = [];
async function listen(connection: (socket: WebSocket) => void, status?: number) {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: (info, done) => {
    requests.push(info.req);
    if (status) done(false, status);
    else done(true);
  } });
  await new Promise<void>(resolve => server!.once('listening', resolve));
  server.on('connection', socket => { socket.on('error', () => {}); connection(socket); });
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/realtime?intent=transcription`;
}
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.abort();
  for (const socket of server?.clients ?? []) socket.terminate();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
  requests.length = 0;
  vi.restoreAllMocks();
});
const access = (url: string): SpeechServerAccess => ({
  protocol: 'openai', url, token: 'synthetic-key', name: 'Synthetic OpenAI', model: 'gpt-live-transcribe',
});
function open(url: string, partial: (text: string) => void = () => {}, signal = new AbortController().signal) {
  const stream = openRemoteStream(access(url), partial, signal);
  streams.push(stream);
  return stream;
}
function send(socket: WebSocket, event: object) { socket.send(JSON.stringify(event)); }
const configured = (socket: WebSocket) => send(socket, { type: 'session.updated', session: {
  type: 'transcription', audio: { input: {
    format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-live-transcribe' }, turn_detection: null,
  } },
} });
const committed = (socket: WebSocket, item = 'synthetic-item') =>
  send(socket, { type: 'input_audio_buffer.committed', item_id: item, previous_item_id: null });
const completed = (socket: WebSocket, text: string, item = 'synthetic-item') =>
  send(socket, { type: 'conversation.item.input_audio_transcription.completed', item_id: item, content_index: 0, transcript: text });
const delta = (socket: WebSocket, text: string, item = 'synthetic-item') =>
  send(socket, { type: 'conversation.item.input_audio_transcription.delta', item_id: item, content_index: 0, delta: text });
const failed = (socket: WebSocket, item = 'synthetic-item') => send(socket, {
  type: 'conversation.item.input_audio_transcription.failed', item_id: item, content_index: 0,
  error: { type: 'server_error', code: 'synthetic_error', message: 'synthetic-private-server-content' },
});
function onCommit(socket: WebSocket, respond: () => void) {
  socket.on('message', data => {
    const packet = JSON.parse(String(data));
    if (packet.type === 'session.update') configured(socket);
    if (packet.type === 'input_audio_buffer.commit') respond();
  });
}
function finishAudio(url: string, partial: (text: string) => void = () => {}) {
  const stream = open(url, partial);
  stream.push(new Float32Array(3200));
  return stream.finish();
}

describe('OpenAI Realtime transcription', () => {
  it('attributes actual PCM bytes on either side of UTC midnight and retains a single request count', async () => {
    let wall = Date.UTC(2026, 9, 30, 23, 59, 59);
    vi.spyOn(Date, 'now').mockImplementation(() => wall);
    const first = Promise.withResolvers<void>();
    const audioByMinute = new Map<number, number>();
    const url = await listen(socket => socket.on('message', data => {
      const packet = JSON.parse(String(data));
      if (packet.type === 'session.update') configured(socket);
      if (packet.type === 'input_audio_buffer.append') {
        const minute = Math.floor(wall / 60000) * 60000;
        audioByMinute.set(minute, (audioByMinute.get(minute) ?? 0) + Buffer.from(packet.audio, 'base64').length);
        first.resolve();
      }
      if (packet.type === 'input_audio_buffer.commit') { committed(socket); completed(socket, '合成转写'); }
    }));
    const firstProgress = Promise.withResolvers<void>();
    const usage = Object.assign(vi.fn(), { transfer: vi.fn((sample: SpeechTransferSample) => {
      if (sample.audioMs > 0) firstProgress.resolve();
    }) });
    const stream = openRemoteStream(access(url), () => {}, new AbortController().signal, usage);
    streams.push(stream);
    stream.push(new Float32Array(2400));
    await first.promise;
    // Even an idle stream with no later frame or provider acknowledgement reports the first bytes.
    await firstProgress.promise;
    expect(usage).not.toHaveBeenCalled();
    wall += 2000;
    stream.push(new Float32Array(3200));
    await expect(stream.finish()).resolves.toBe('合成转写');
    const samples = usage.transfer.mock.calls.map(([s]) => s);
    expect(samples.reduce((n, s) => n + s.requests, 0)).toBe(1);
    expect(new Set(samples.map(s => s.minuteAt)).size).toBe(2);
    for (const [minute, bytes] of audioByMinute) {
      const ms = samples.filter(s => s.minuteAt === minute).reduce((n, s) => n + s.audioMs, 0);
      expect(ms).toBeCloseTo(bytes / 48, 6);
    }
    expect(usage).toHaveBeenCalledTimes(1);
  });
  it('authenticates a transcription session, waits for session.updated and commits queued audio exactly once', async () => {
    const packets: any[] = [], audio: Buffer[] = [];
    const update = Promise.withResolvers<WebSocket>();
    let accepted = false, prematureAudio = false;
    const url = await listen(socket => socket.on('message', (data, binary) => {
      if (binary) return;
      const packet = JSON.parse(String(data));
      packets.push(packet);
      if (packet.type === 'session.update') update.resolve(socket);
      if (packet.type === 'input_audio_buffer.append') {
        if (!accepted) prematureAudio = true;
        audio.push(Buffer.from(packet.audio, 'base64'));
      }
      if (packet.type === 'input_audio_buffer.commit') {
        committed(socket);
        completed(socket, '合成最终转写');
      }
    }));
    const owner = new AbortController();
    const stream = open(url, () => {}, owner.signal);
    stream.push(new Float32Array(3200).fill(0.25));
    const result = stream.finish();
    void stream.finish();
    const socket = await update.promise;
    expect(packets).toEqual([{ type: 'session.update', session: {
      type: 'transcription', audio: { input: {
        format: { type: 'audio/pcm', rate: 24000 }, transcription: { model: 'gpt-live-transcribe' }, turn_detection: null,
      } },
    } }]);
    send(socket, { type: 'session.created', session: { type: 'transcription' } });
    await nextTurn();
    expect(packets.map(packet => packet.type)).toEqual(['session.update']);
    accepted = true;
    configured(socket);
    configured(socket);
    await expect(result).resolves.toBe('合成最终转写');
    await nextTurn();
    expect(prematureAudio).toBe(false);
    expect(packets.filter(packet => packet.type === 'input_audio_buffer.commit')).toHaveLength(1);
    expect(Buffer.concat(audio)).toHaveLength(4800 * 2);
    expect(packets.at(-1).type).toBe('input_audio_buffer.commit');
    expect(requests[0].url).toBe('/v1/realtime?intent=transcription');
    expect(requests[0].headers.authorization).toBe('Bearer synthetic-key');
    expect(requests[0].headers['openai-beta']).toBeUndefined();
    expect(requests[0].headers['sec-websocket-protocol']).toBeUndefined();
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0);
  });

  it('resamples 16 kHz PCM to continuous 24 kHz with identical output for arbitrary push boundaries', async () => {
    const recordings: Buffer[][] = [];
    const url = await listen(socket => {
      const recording: Buffer[] = [];
      recordings.push(recording);
      socket.on('message', data => {
        const packet = JSON.parse(String(data));
        if (packet.type === 'session.update') configured(socket);
        if (packet.type === 'input_audio_buffer.append') recording.push(Buffer.from(packet.audio, 'base64'));
        if (packet.type === 'input_audio_buffer.commit') { committed(socket); completed(socket, '完成'); }
      });
    });
    const input = Float32Array.from({ length: 3201 }, (_, index) => -0.8 + index / 2000);
    const whole = open(url);
    whole.push(input);
    await whole.finish();
    const split = open(url);
    let offset = 0;
    for (const length of [1, 2, 17, 511, 3, 1001, 1666]) {
      split.push(input.subarray(offset, offset + length));
      offset += length;
    }
    expect(offset).toBe(input.length);
    await split.finish();
    const pcm = Buffer.concat(recordings[0]);
    expect(Buffer.concat(recordings[1])).toEqual(pcm);
    expect(pcm.length / 2).toBe(Math.ceil(input.length * 3 / 2));
    expect(Math.abs((pcm.length / 2) / 24000 - input.length / 16000)).toBeLessThanOrEqual(1 / 24000);
    let maximumError = 0;
    for (let index = 0; index < pcm.length / 2; index++) {
      const value = -0.8 + Math.min(index * 2 / 3, input.length - 1) / 2000;
      maximumError = Math.max(maximumError, Math.abs(pcm.readInt16LE(index * 2) - Math.round(value * 0x7fff)));
    }
    expect(maximumError).toBeLessThanOrEqual(2);
  });

  it('publishes incremental deltas while audio is arriving, before the local sentence is committed', async () => {
    const partials: string[] = [];
    const shown = Promise.withResolvers<void>();
    let commits = 0, sent = false;
    const url = await listen(socket => socket.on('message', data => {
      const packet = JSON.parse(String(data));
      if (packet.type === 'session.update') configured(socket);
      if (packet.type === 'input_audio_buffer.append' && !sent) {
        sent = true;
        delta(socket, '请'); delta(socket, '介绍'); delta(socket, '不能混入', 'another-item');
      }
      if (packet.type === 'input_audio_buffer.commit') {
        commits++;
        completed(socket, '错误终稿', 'another-item');
        committed(socket);
        delta(socket, '项目');
        completed(socket, '请介绍项目。');
      }
    }));
    const stream = open(url, text => { partials.push(text); if (text === '请介绍') shown.resolve(); });
    stream.push(new Float32Array(3200).fill(0.1));
    await shown.promise;
    expect(commits).toBe(0);
    expect(partials).toEqual(['请', '请介绍']);
    await expect(stream.finish()).resolves.toBe('请介绍项目。');
    expect(partials).toEqual(['请', '请介绍', '请介绍项目']);
  });

  it.each([false, true])('matches completed transcripts to committed item ids regardless of acknowledgement order (completedFirst=%s)', async completedFirst => {
    const url = await listen(socket => socket.on('message', data => {
      const packet = JSON.parse(String(data));
      if (packet.type === 'session.update') configured(socket);
      if (packet.type === 'input_audio_buffer.commit') {
        completed(socket, '其他项目的内容', 'another-item');
        failed(socket, 'another-item');
        if (!completedFirst) committed(socket);
        completed(socket, '属于当前句的完整内容');
        if (completedFirst) committed(socket);
      }
    }));
    const stream = open(url);
    stream.push(new Float32Array(3200));
    await expect(stream.finish()).resolves.toBe('属于当前句的完整内容');
  });

  it.each([false, true])('rejects a failed matching item without exposing service diagnostics (failureFirst=%s)', async failureFirst => {
    const url = await listen(socket => socket.on('message', data => {
      const packet = JSON.parse(String(data));
      if (packet.type === 'session.update') configured(socket);
      if (packet.type === 'input_audio_buffer.commit') {
        if (!failureFirst) committed(socket);
        failed(socket);
        if (failureFirst) committed(socket);
      }
    }));
    const stream = open(url);
    stream.push(new Float32Array(3200));
    const error = await stream.finish().catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain('synthetic-private-server-content');
    expect((error as Error).message).toMatch(/OpenAI/);
  });

  it('verifies the realtime endpoint using synthetic silence and its final transcription event', async () => {
    let audioBytes = 0;
    const url = await listen(socket => socket.on('message', data => {
      const packet = JSON.parse(String(data));
      if (packet.type === 'session.update') configured(socket);
      if (packet.type === 'input_audio_buffer.append') audioBytes += Buffer.from(packet.audio, 'base64').length;
      if (packet.type === 'input_audio_buffer.commit') { committed(socket); completed(socket, ''); }
    }));
    await expect(verifyRemoteSpeech(access(url), new AbortController().signal)).resolves.toBeUndefined();
    expect(audioBytes).toBe(12000 * 2);
  });

  it.each([401, 403])('reports an authentication refusal during websocket upgrade (%s)', async status => {
    const url = await listen(() => {}, status);
    await expect(open(url).finish()).rejects.toThrow('未接受密钥');
  });

  it('cancels an active realtime sentence and releases its owner listener', async () => {
    const started = Promise.withResolvers<void>();
    const url = await listen(socket => socket.on('message', data => {
      const packet = JSON.parse(String(data));
      if (packet.type === 'session.update') configured(socket);
      if (packet.type === 'input_audio_buffer.append') started.resolve();
    }));
    const owner = new AbortController();
    const stream = open(url, () => {}, owner.signal);
    stream.push(new Float32Array(3200));
    await started.promise;
    owner.abort();
    await expect(stream.finish()).rejects.toThrow('已取消');
    expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0);
  });

  it.each([false, true])('rejects a socket close before the committed final result (abnormal=%s)', async abnormal => {
    const url = await listen(socket => socket.on('message', data => {
      const packet = JSON.parse(String(data));
      if (packet.type === 'session.update') configured(socket);
      if (packet.type === 'input_audio_buffer.commit') {
        committed(socket);
        if (abnormal) socket.terminate();
        else socket.close();
      }
    }));
    const stream = open(url);
    stream.push(new Float32Array(3200));
    await expect(stream.finish()).rejects.toThrow('提前断开');
  });
});

describe('OpenAI realtime response boundaries', () => {
  it('returns fixed API errors rather than private response text', async () => {
    const url = await listen(socket => socket.once('message', () => send(socket, {
      type: 'error', error: { code: 'synthetic-private-code', message: 'synthetic-private-server-content' },
    })));
    const error = await open(url).finish().catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/OpenAI/);
    expect((error as Error).message).not.toMatch(/synthetic-private/);
  });

  it.each([
    'synthetic-private-response: not json',
    JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'item', delta: { private: 'content' } }),
    JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'item', transcript: { private: 'content' } }),
    JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 123 }),
  ])('rejects malformed response fields with a fixed diagnostic (%#)', async response => {
    const url = await listen(socket => onCommit(socket, () => socket.send(response)));
    await expect(finishAudio(url)).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
  });

  it('bounds accumulated incremental text across multiple valid websocket frames', async () => {
    const url = await listen(socket => onCommit(socket, () => {
      delta(socket, 'x'.repeat(2 * 1024 * 1024));
      delta(socket, 'x'.repeat(2 * 1024 * 1024));
      delta(socket, 'x');
    }));
    const partial = vi.fn();
    await expect(finishAudio(url, partial)).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
    expect(partial.mock.calls.map(([text]) => text.length)).toEqual([2 * 1024 * 1024, 4 * 1024 * 1024]);
  });

  it('bounds cached unacknowledged completion text across different items', async () => {
    const url = await listen(socket => onCommit(socket, () => {
      completed(socket, 'x'.repeat(2 * 1024 * 1024), 'first');
      completed(socket, 'x'.repeat(2 * 1024 * 1024), 'second');
      completed(socket, 'x', 'third');
    }));
    await expect(finishAudio(url)).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
  });

  it('bounds the number of item results buffered before a commit acknowledgement', async () => {
    const url = await listen(socket => onCommit(socket, () => {
      for (let index = 0; index < 9; index++) completed(socket, 'synthetic', 'item-' + index);
    }));
    await expect(finishAudio(url)).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
  });
});
