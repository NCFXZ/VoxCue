import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { openRemoteStream, verifyRemoteSpeech } from '../../electron/backend/speech/remote';
import { transcribeSentence } from '../../electron/backend/selfHosted/transcription';
import type { SpeechServerAccess } from '../../electron/contracts/speech';

let server: WebSocketServer | undefined;
async function listen(connection: (socket: WebSocket) => void, binaryOnly = false) {
  server = new WebSocketServer({
    host: '127.0.0.1', port: 0,
    verifyClient: (info, done) => done(!binaryOnly || info.req.headers['sec-websocket-protocol'] === 'binary'),
    handleProtocols: (protocols) => protocols.has('binary') ? 'binary' : false,
  });
  await new Promise<void>((resolve) => server!.once('listening', resolve));
  server.on('connection', connection);
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const access = (url: string, protocol: SpeechServerAccess['protocol']): SpeechServerAccess =>
  ({ url, protocol, token: '', name: '合成服务' });
afterEach(async () => {
  for (const socket of server?.clients ?? []) socket.terminate();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  vi.restoreAllMocks();
});

describe('remote speech response boundaries', () => {
  it('negotiates the binary subprotocol for both FunASR validation and recognition', async () => {
    const protocols: string[] = [];
    const url = await listen((socket) => {
      protocols.push(socket.protocol);
      socket.on('message', (data, binary) => {
        if (!binary && JSON.parse(String(data)).is_speaking === false)
          socket.send(JSON.stringify({ mode: '2pass-offline', text: '合成终稿', is_final: true }));
      });
    }, true);
    const service = access(url, 'funasr');
    await expect(verifyRemoteSpeech(service, new AbortController().signal)).resolves.toBeUndefined();
    const stream = openRemoteStream(service, () => {}, new AbortController().signal);
    await expect(stream.finish()).resolves.toBe('合成终稿');
    expect(protocols).toEqual(['binary', 'binary']);
  });

  it('does not expose malformed server response content through parser errors', async () => {
    const url = await listen((socket) => socket.send('synthetic-private-response: not json'));
    const stream = openRemoteStream(access(url, 'funasr'), () => {}, new AbortController().signal);
    await expect(stream.finish()).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
  });

  it.each(['funasr', 'dashscope'] as const)('bounds accumulated transcript text across multiple %s frames', async (protocol) => {
    const url = await listen((socket) => socket.once('message', () => {
      for (let index = 0; index < 3; index++) socket.send(JSON.stringify(protocol === 'funasr'
        ? { mode: '2pass-offline', text: 'x'.repeat(2 * 1024 * 1024), is_final: false }
        : { header: { event: 'result-generated' }, payload: {
          output: { sentence: { text: 'x'.repeat(2 * 1024 * 1024), sentence_end: true } },
        } }));
    }));
    const partial = vi.fn();
    const stream = openRemoteStream(access(url, protocol), partial, new AbortController().signal);
    await expect(stream.finish()).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
    expect(partial.mock.calls.map(([text]) => text.length)).toEqual([2 * 1024 * 1024, 4 * 1024 * 1024]);
  });

  it.each([45000001, 45000002])('only accepts the empty-audio verification code (%s)', async (code) => {
    const url = await listen((socket) => socket.once('message', () => {
      const frame = Buffer.alloc(12);
      frame.set([0x11, 0xf0, 0x10, 0]);
      frame.writeUInt32BE(code, 4);
      socket.send(frame);
    }));
    const result = verifyRemoteSpeech(access(url, 'volcengine'), new AbortController().signal);
    if (code === 45000002) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow('45000001');
  });

  it.each([
    ['result', 1], ['result', -1], ['error', 1], ['error', -1],
  ] as const)('rejects a %s frame whose declared payload differs by %s bytes', async (kind, difference) => {
    const body = Buffer.from(kind === 'result' ? `${JSON.stringify({ result: { text: '不应成为终稿' } })} ` : 'synthetic error');
    const header = Buffer.alloc(kind === 'result' ? 12 : 16);
    header.set([0x11, kind === 'result' ? 0x93 : 0xf1, 0x10, 0]);
    header.writeInt32BE(-1, 4);
    if (kind === 'error') header.writeUInt32BE(45000002, 8);
    header.writeUInt32BE(body.length + difference, header.length - 4);
    const url = await listen(socket => socket.once('message', () => socket.send(Buffer.concat([header, body]))));
    const partial = vi.fn();
    const service = access(url, 'volcengine');
    const result = kind === 'error' ? verifyRemoteSpeech(service, new AbortController().signal)
      : openRemoteStream(service, partial, new AbortController().signal).finish();
    await expect(result).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
    expect(partial).not.toHaveBeenCalled();
  });

  it.each([false, true])('accepts correctly sized sequenced responses (gzip: %s)', async (compressed) => {
    const frame = (text: string, sequence: number) => {
      const json = Buffer.from(JSON.stringify({ result: { text } }));
      const body = compressed ? gzipSync(json) : json;
      const header = Buffer.alloc(12);
      header.set([0x11, sequence < 0 ? 0x93 : 0x91, compressed ? 0x11 : 0x10, 0]);
      header.writeInt32BE(sequence, 4);
      header.writeUInt32BE(body.length, 8);
      return Buffer.concat([header, body]);
    };
    const url = await listen(socket => socket.once('message', () => {
      socket.send(frame('中间', 1));
      socket.send(frame('正常终稿', -2));
    }));
    const partial = vi.fn();
    const stream = openRemoteStream(access(url, 'volcengine'), partial, new AbortController().signal);
    await expect(stream.finish()).resolves.toBe('正常终稿');
    expect(partial.mock.calls).toEqual([['中间'], ['正常终稿']]);
  });

  it('rejects a small compressed frame whose decoded payload exceeds the WebSocket limit', async () => {
    const body = gzipSync(Buffer.from(JSON.stringify({ result: { text: 'x'.repeat(4 * 1024 * 1024) } })));
    expect(body.length).toBeLessThan(8192);
    const url = await listen((socket) => socket.once('message', () => {
      const header = Buffer.from([0x11, 0x92, 0x11, 0]);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(body.length);
      socket.send(Buffer.concat([header, size, body]));
    }));
    const partial = vi.fn();
    const stream = openRemoteStream(access(url, 'volcengine'), partial, new AbortController().signal);
    await expect(stream.finish()).rejects.toThrow(/^语音服务返回的数据格式无效。$/);
    expect(partial).not.toHaveBeenCalled();
  });
});

describe('sentence transcription response boundaries', () => {
  const service = { url: 'http://127.0.0.1:1/v1', token: '' };
  it('stops reading an oversized chunked response and cancels the body', async () => {
    let chunks = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunks++ < 8) controller.enqueue(new Uint8Array(32768).fill(0x78));
        else controller.close();
      }, cancel,
    });
    const fetcher = vi.fn(async () => new Response(body)) as unknown as typeof fetch;
    await expect(transcribeSentence(service, new Float32Array(80), new AbortController().signal, fetcher))
      .rejects.toThrow('返回的数据过大');
    expect(chunks).toBeLessThan(8);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels a stalled response body when the owner aborts after headers', async () => {
    const cancel = vi.fn();
    const controller = new AbortController();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel }))) as unknown as typeof fetch;
    const result = transcribeSentence(service, new Float32Array(80), controller.signal, fetcher);
    const assertion = expect(result).rejects.toThrow('synthetic cancellation');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    controller.abort(Error('synthetic cancellation'));
    await assertion;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('bounds the body read with the same deadline as the request', async () => {
    const cancel = vi.fn();
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel }))) as unknown as typeof fetch;
    const result = transcribeSentence(service, new Float32Array(80), new AbortController().signal, fetcher);
    const assertion = expect(result).rejects.toThrow('无法读取自建语音服务器的响应');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(timeout).toHaveBeenCalledWith(30000);
    deadline.abort(new DOMException('Timed out', 'TimeoutError'));
    await assertion;
    expect(cancel).toHaveBeenCalledOnce();
  });
});
