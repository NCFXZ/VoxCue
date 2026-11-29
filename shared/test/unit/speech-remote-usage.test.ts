import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { openRemoteStream, verifyRemoteSpeech, type RemoteStream } from '../../electron/backend/speech/remote';
import type { SpeechServerAccess } from '../../electron/contracts/speech';

type Protocol = 'openai' | 'dashscope' | 'volcengine';
type Report = { id: string; audioMs: number };
const protocols: Protocol[] = ['openai', 'dashscope', 'volcengine'];
let server: WebSocketServer | undefined;
const streams: RemoteStream[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.abort();
  for (const socket of server?.clients ?? []) socket.terminate();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
});
async function listen(connection: (socket: WebSocket) => void, status?: number) {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0,
    verifyClient: (_info, done) => status ? done(false, status) : done(true) });
  await new Promise<void>(resolve => server!.once('listening', resolve));
  server.on('connection', socket => { socket.on('error', () => {}); connection(socket); });
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const access = (url: string, protocol: Protocol): SpeechServerAccess => ({
  url, protocol, token: 'synthetic-key', name: 'Synthetic speech',
  model: protocol === 'openai' ? 'gpt-live-transcribe'
    : protocol === 'dashscope' ? 'fun-asr-realtime' : 'volc.seedasr.sauc.duration',
});
function open(url: string, protocol: Protocol, report: (value: Report) => void, signal = new AbortController().signal) {
  const stream = openRemoteStream(access(url, protocol), () => {}, signal, report);
  streams.push(stream);
  return stream;
}
const send = (socket: WebSocket, value: object) => socket.send(JSON.stringify(value));
function ready(socket: WebSocket, protocol: Protocol) {
  if (protocol === 'openai') send(socket, { type: 'session.updated', session: { type: 'transcription' } });
  if (protocol === 'dashscope') send(socket, { header: { event: 'task-started' } });
}
function complete(socket: WebSocket, protocol: Protocol) {
  if (protocol === 'openai') {
    send(socket, { type: 'input_audio_buffer.committed', item_id: 'synthetic-item' });
    send(socket, { type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'synthetic-item', content_index: 0, transcript: '合成终稿' });
  } else if (protocol === 'dashscope') send(socket, { header: { event: 'task-finished' } });
  else {
    const body = gzipSync(Buffer.from(JSON.stringify({ result: { text: '合成终稿' } })));
    const frame = Buffer.alloc(8);
    frame.set([0x11, 0x92, 0x11, 0]);
    frame.writeUInt32BE(body.length, 4);
    socket.send(Buffer.concat([frame, body]));
  }
}
function failure(socket: WebSocket, protocol: Protocol) {
  if (protocol === 'openai') send(socket, { type: 'error', error: { message: 'synthetic-private-error' } });
  else if (protocol === 'dashscope') send(socket, { header: { event: 'task-failed', error_code: 'synthetic_failure' } });
  else {
    const frame = Buffer.alloc(12);
    frame.set([0x11, 0xf0, 0x10, 0]);
    frame.writeUInt32BE(45000000, 4);
    socket.send(frame);
  }
}
function decode(data: Buffer, binary: boolean, protocol: Protocol) {
  if (protocol === 'volcengine') {
    const type = data[1] >> 4;
    return { configuration: type === 1,
      audio: type === 2 ? gunzipSync(data.subarray(8)) : Buffer.alloc(0),
      end: type === 2 && !!(data[1] & 2) };
  }
  if (binary) return { configuration: false, audio: data, end: false };
  const packet = JSON.parse(String(data));
  return { configuration: packet.type === 'session.update' || packet.header?.action === 'run-task',
    audio: packet.type === 'input_audio_buffer.append' ? Buffer.from(packet.audio, 'base64') : Buffer.alloc(0),
    end: packet.type === 'input_audio_buffer.commit' || packet.header?.action === 'finish-task' };
}

describe('local speech API usage counts actual submitted PCM', () => {
  it.each(protocols)('%s excludes verification, counts one sentence once and measures its decoded wire samples', async (protocol) => {
    const recordings: Buffer[][] = [];
    const reports: Report[] = [];
    const url = await listen(socket => {
      const audio: Buffer[] = [];
      recordings.push(audio);
      socket.on('message', (data, binary) => {
        const packet = decode(data as Buffer, binary, protocol);
        if (packet.configuration) ready(socket, protocol);
        if (packet.audio.length) audio.push(packet.audio);
        if (packet.end) complete(socket, protocol);
      });
    });
    await verifyRemoteSpeech(access(url, protocol), new AbortController().signal);
    expect(recordings).toHaveLength(1);
    expect(Buffer.concat(recordings[0]).length / 2).toBe(protocol === 'openai' ? 12000 : 8000);
    expect(reports).toEqual([]);
    const stream = open(url, protocol, value => reports.push(value));
    const samples = new Float32Array(3201).fill(0.25);
    for (const [start, end] of [[0, 17], [17, 1017], [1017, 3201]]) stream.push(samples.subarray(start, end));
    const result = stream.finish();
    expect(stream.finish()).toBe(result);
    await result;
    stream.abort();
    await nextTurn();
    const sampleCount = Buffer.concat(recordings[1]).length / 2;
    expect(sampleCount).toBe(protocol === 'openai' ? 4802 : 3201);
    expect(reports).toHaveLength(1);
    expect(reports[0].id).toEqual(expect.any(String));
    expect(reports[0].id.length).toBeGreaterThan(0);
    expect(reports[0].audioMs).toBeCloseTo(sampleCount / (protocol === 'openai' ? 24 : 16), 8);
  });

  it.each(protocols)('%s retains submitted audio on cancellation and excludes the unsent tail', async (protocol) => {
    const received = Promise.withResolvers<void>();
    let bytes = 0;
    const reports: Report[] = [];
    const url = await listen(socket => socket.on('message', (data, binary) => {
      const packet = decode(data as Buffer, binary, protocol);
      if (packet.configuration) ready(socket, protocol);
      bytes += packet.audio.length;
      if (bytes >= (protocol === 'openai' ? 9600 : 6400)) received.resolve();
    }));
    const owner = new AbortController();
    const stream = open(url, protocol, value => reports.push(value), owner.signal);
    stream.push(new Float32Array(3201));
    await received.promise;
    expect(reports).toEqual([]);
    owner.abort();
    expect(reports).toMatchObject([{ audioMs: 200 }]);
    await expect(stream.finish()).rejects.toThrow();
    stream.abort();
    await nextTurn();
    expect(reports).toHaveLength(1);
    expect(bytes).toBe(protocol === 'openai' ? 9600 : 6400);
  });

  it.each(['openai', 'dashscope'] as const)('%s counts an opened request with zero audio when cancelled before configuration ACK', async (protocol) => {
    const configured = Promise.withResolvers<void>();
    const reports: Report[] = [];
    let bytes = 0;
    const url = await listen(socket => socket.on('message', (data, binary) => {
      const packet = decode(data as Buffer, binary, protocol);
      if (packet.configuration) configured.resolve();
      bytes += packet.audio.length;
    }));
    const stream = open(url, protocol, value => reports.push(value));
    stream.push(new Float32Array(6400));
    await configured.promise;
    stream.abort();
    expect(reports).toMatchObject([{ audioMs: 0 }]);
    await expect(stream.finish()).rejects.toThrow();
    await nextTurn();
    expect(bytes).toBe(0);
    expect(reports).toHaveLength(1);
  });

  it.each(protocols)('%s counts a failed handshake once without counting queued PCM', async (protocol) => {
    const reports: Report[] = [];
    const url = await listen(() => {}, 401);
    const stream = open(url, protocol, value => reports.push(value));
    stream.push(new Float32Array(3200));
    await expect(stream.finish()).rejects.toThrow('密钥');
    expect(reports).toMatchObject([{ audioMs: 0 }]);
    stream.abort();
    await nextTurn();
    expect(reports).toHaveLength(1);
  });

  it.each(protocols)('%s keeps sent audio when recognition fails and reports before returning the failure', async (protocol) => {
    const reports: Report[] = [];
    let bytes = 0;
    const url = await listen(socket => socket.on('message', (data, binary) => {
      const packet = decode(data as Buffer, binary, protocol);
      if (packet.configuration) ready(socket, protocol);
      bytes += packet.audio.length;
      if (packet.end) failure(socket, protocol);
    }));
    const stream = open(url, protocol, value => reports.push(value));
    stream.push(new Float32Array(3201));
    await expect(stream.finish()).rejects.toThrow();
    expect(reports).toHaveLength(1);
    expect(reports[0].audioMs).toBeCloseTo(bytes / (protocol === 'openai' ? 48 : 32), 8);
    expect(reports[0].audioMs).toBeGreaterThan(200);
    stream.abort();
    await nextTurn();
    expect(reports).toHaveLength(1);
  });

  it.each(protocols)('%s does not create a request or usage report for an already cancelled owner', async (protocol) => {
    let requests = 0;
    const reports: Report[] = [];
    const url = await listen(() => { requests++; });
    const owner = new AbortController();
    owner.abort();
    expect(() => open(url, protocol, value => reports.push(value), owner.signal)).toThrow();
    await nextTurn();
    expect(requests).toBe(0);
    expect(reports).toEqual([]);
  });
});
