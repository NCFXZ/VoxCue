// Runs in the speech recognizer thread and in the main process (key checks): keep it
// free of Electron and chat dependencies.
import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { connectServer, maximumQueuedBytes, maximumResponseBytes, nodeSpeechSocket, type ConnectSpeech, type SpeechSocket } from './socket';
import type { SpeechServerAccess, SpeechTransferSample } from '../../contracts/speech';
import { speechHttpFailure, speechTransportError, transcribeSentence } from '../selfHosted/transcription';

/** One recognition session per sentence found by the local VAD. */
export interface RemoteStream {
  /** Settles after usage has been reported, including cancellation before finish(). */
  readonly result: Promise<string>;
  push(samples: Float32Array): void;
  /** Ends the audio and resolves with the final text. */
  finish(): Promise<string>;
  abort(): void;
}
type Partial = (text: string) => void;
export interface RemoteSpeechUsage { id: string; audioMs: number }
type Usage = ((usage: RemoteSpeechUsage) => void) & { transfer?: (sample: SpeechTransferSample) => void };
type StreamAccess = SpeechServerAccess & { connect?: ConnectSpeech };
function transcriptText(...parts: string[]) {
  if (parts.reduce((size, text) => size + Buffer.byteLength(text, 'utf8'), 0) > maximumResponseBytes)
    throw Error('语音服务返回的数据过大。');
  return parts.join('');
}

export function pcm16(samples: Float32Array) {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 0x7fff), index * 2));
  return bytes;
}

const handshakeFailure = (status?: number) =>
  status === 401 || status === 403
    ? '语音服务未接受密钥或令牌，请检查后重试。'
    : status === 429
      ? '语音服务繁忙或已达调用上限，请稍后重试。'
      : '无法连接到语音服务，请检查地址和网络。';
function providerFailure(code: unknown) {
  switch (code) {
    case 'invalid_api_key': case 'authentication_error': case 'InvalidApiKey': case 'AccessDenied': return 'auth';
    case 'rate_limit_exceeded': case 'rate_limit_error': case 'Throttling': case 'Throttling.RateQuota': return 'rate_limit';
    case 'request_timeout': case 'RequestTimeout': return 'timeout';
    default: return 'provider';
  }
}

/** A protocol session: `start` runs once the socket opens; `deliver` sends a batch of PCM16. */
abstract class SocketStream implements RemoteStream {
  protected socket: SpeechSocket;
  protected ready = false;
  private queued: Buffer[] = [];
  private pending = Buffer.alloc(0);
  protected ended = false;
  protected settled = false;
  private readonly usageId = randomUUID();
  private sentAudioMs = 0;
  private transferMinute = 0;
  private transferAudioMs = 0;
  private transferRequests = 0;
  private transferSequence = 0;
  private transferTimer?: NodeJS.Timeout;
  private readonly cancel = () => this.abort();
  private resolve!: (text: string) => void;
  private reject!: (error: Error) => void;
  readonly result = new Promise<string>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
  constructor(
    access: StreamAccess,
    protected readonly partial: Partial,
    private readonly chunkBytes: number,
    private readonly signal: AbortSignal,
    private readonly usage?: Usage,
  ) {
    void this.result.catch(() => {});
    signal.throwIfAborted();
    this.socket = connectServer(access, access.connect ?? nodeSpeechSocket);
    if (usage?.transfer) {
      this.transferMinute = Math.floor(Date.now() / 60000) * 60000;
      this.transferRequests = 1;
      this.flushTransfer();
    }
    this.socket.on('open', () => { if (!this.settled) this.start(); });
    this.socket.on('message', (data, binary) => {
      if (this.settled) return;
      try {
        this.receive(Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]), binary);
      } catch {
        this.fail(speechTransportError('语音服务返回的数据格式无效。', 'response'));
      }
    });
    this.socket.on('unexpected-response', (_request, response) =>
      this.fail(speechTransportError(handshakeFailure(response.statusCode), speechHttpFailure(response.statusCode))));
    this.socket.on('error', () => this.fail(speechTransportError(handshakeFailure(), 'network')));
    this.socket.on('close', (code) => {
      if (!this.settled) this.closed(code);
    });
    signal.addEventListener('abort', this.cancel, { once: true });
    if (signal.aborted) this.abort();
  }
  protected abstract start(): void;
  protected abstract receive(data: Buffer, binary: boolean): void;
  protected abstract deliver(audio: Buffer, last: boolean): void;
  /** The server closed without a final answer. */
  protected closed(_code: number) {
    this.fail(speechTransportError('语音服务提前断开了连接。', 'disconnect'));
  }
  /** Called by the protocol once it accepts audio. */
  protected open() {
    this.ready = true;
    for (const audio of this.queued) this.deliver(audio, false);
    this.queued = [];
    if (this.ended) this.flush(true);
  }
  private flush(last: boolean) {
    while (this.pending.length >= this.chunkBytes) {
      this.deliver(this.pending.subarray(0, this.chunkBytes), false);
      this.pending = this.pending.subarray(this.chunkBytes);
    }
    if (!last) return;
    // The final packet carries the remainder, possibly empty, and the end marker.
    const rest = this.pending;
    this.pending = Buffer.alloc(0);
    this.deliver(rest, true);
  }
  push(samples: Float32Array) {
    if (this.ended || this.settled) return;
    if (!this.ready && this.queued.length * this.chunkBytes + this.pending.length + samples.length * 2 > maximumQueuedBytes)
      return this.fail(speechTransportError('无法连接到语音服务，请检查地址和网络。', 'network'));
    this.pending = Buffer.concat([this.pending, pcm16(samples)]);
    if (!this.ready) {
      while (this.pending.length >= this.chunkBytes) {
        this.queued.push(this.pending.subarray(0, this.chunkBytes));
        this.pending = this.pending.subarray(this.chunkBytes);
      }
      return;
    }
    this.flush(false);
  }
  finish() {
    if (this.settled) return this.result;
    if (!this.ended) {
      this.ended = true;
      if (this.ready) this.flush(true);
      const timer = setTimeout(() => this.fail(speechTransportError('语音服务在 15 秒内没有返回识别结果。', 'timeout')), 15000);
      void this.result.finally(() => clearTimeout(timer)).catch(() => {});
    }
    return this.result;
  }
  protected send(data: Buffer | string) {
    if (this.socket.readyState !== 1) return false;
    try {
      this.socket.send(data);
      return !this.settled;
    } catch {
      this.fail(speechTransportError('无法连接到语音服务，请检查地址和网络。', 'network'));
      return false;
    }
  }
  protected sendAudio(data: Buffer | string, pcm: Buffer, rate = 16000) {
    const duration = pcm.length / (rate * 2) * 1000;
    if (this.socket.readyState !== 1) return;
    if (this.socket.sendTracked) return this.socket.sendTracked(data, () => this.acceptAudio(duration));
    if (this.send(data)) this.acceptAudio(duration);
  }
  private acceptAudio(duration: number) {
    this.sentAudioMs += duration;
    if (!this.usage?.transfer || !duration) return;
    const minute = Math.floor(Date.now() / 60000) * 60000;
    if (minute !== this.transferMinute) {
      this.flushTransfer();
      this.transferMinute = minute;
    }
    this.transferAudioMs += duration;
    this.transferTimer ??= setTimeout(() => this.flushTransfer(), 1000).unref();
  }
  private flushTransfer() {
    clearTimeout(this.transferTimer);
    this.transferTimer = undefined;
    if (!this.usage?.transfer || !(this.transferAudioMs || this.transferRequests)) return;
    try {
      this.usage.transfer({ id: this.usageId, sequence: ++this.transferSequence, minuteAt: this.transferMinute,
        requests: this.transferRequests, audioMs: this.transferAudioMs });
    } catch { /* Reporting must not interrupt the speech stream. */ }
    this.transferAudioMs = this.transferRequests = 0;
  }
  protected done(text: string) {
    if (this.settled) return;
    this.settled = true;
    this.release();
    this.resolve(text.trim());
    this.socket.close();
  }
  protected fail(error: Error) {
    if (this.settled) return;
    this.settled = true;
    this.release();
    this.reject(error);
    this.socket.terminate();
  }
  private release() {
    this.flushTransfer();
    // Accounting must not change recognition success or cancellation semantics.
    try { this.usage?.({ id: this.usageId, audioMs: this.sentAudioMs }); } catch {}
    this.signal.removeEventListener('abort', this.cancel);
    this.queued = [];
    this.pending = Buffer.alloc(0);
  }
  abort() {
    if (this.settled) return;
    const error = Error('语音识别已取消。');
    const pending = this.usage && this.socket.cancelPending?.();
    if (!pending) return this.fail(error);
    this.settled = true;
    void pending.then(() => {
      this.release();
      this.reject(error);
    });
  }
}

/** OpenAI transcription sessions use 24 kHz PCM and client-side turn commits. */
class OpenAiStream extends SocketStream {
  private inputSamples = 0;
  private outputSamples = 0;
  private previous = 0;
  private text = '';
  private liveItem?: string;
  private committedItem?: string;
  private readonly completed = new Map<string, string | null>();
  private completedBytes = 0;
  private readonly configurationTimer: NodeJS.Timeout;
  constructor(private access: StreamAccess, partial: Partial, signal: AbortSignal, usage?: Usage) {
    super(access, partial, 4800, signal, usage);
    this.configurationTimer = setTimeout(() => this.fail(speechTransportError('无法连接到语音服务，请检查地址和网络。', 'timeout')), 10000);
    void this.result.finally(() => {
      clearTimeout(this.configurationTimer);
      this.completed.clear();
      this.text = '';
    }).catch(() => {});
  }
  protected start() {
    this.send(JSON.stringify({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: { input: {
          format: { type: 'audio/pcm', rate: 24000 },
          transcription: { model: this.access.model },
          turn_detection: null,
        } },
      },
    }));
  }
  push(samples: Float32Array) {
    if (this.ended || this.settled) return;
    // Keep the interpolation phase across VAD frames; resampling each frame
    // separately would repeat or drop boundary samples.
    const converted = new Float32Array(Math.ceil(samples.length * 1.5) + 1);
    let count = 0;
    for (const sample of samples) {
      const index = this.inputSamples++;
      while (this.outputSamples * 2 <= index * 3) {
        const fraction = (this.outputSamples * 2 - (index - 1) * 3) / 3;
        converted[count++] = index ? this.previous + (sample - this.previous) * fraction : sample;
        ++this.outputSamples;
      }
      this.previous = sample;
    }
    super.push(converted.subarray(0, count));
  }
  finish() {
    if (!this.ended && !this.settled) {
      const tail = Math.ceil(this.inputSamples * 1.5) - this.outputSamples;
      if (tail) super.push(new Float32Array(tail).fill(this.previous));
    }
    return super.finish();
  }
  protected deliver(audio: Buffer, last: boolean) {
    if (audio.length) this.sendAudio(JSON.stringify({ type: 'input_audio_buffer.append', audio: audio.toString('base64') }), audio, 24000);
    if (last) this.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
  }
  private item(value: unknown): string {
    if (typeof value !== 'string' || !value.length || value.length > 512) throw Error();
    return value;
  }
  private finishItem() {
    if (!this.ended || !this.committedItem || !this.completed.has(this.committedItem)) return;
    const text = this.completed.get(this.committedItem)!;
    if (text === null) this.fail(Error('OpenAI 语音识别失败，请稍后重试。'));
    else this.done(text);
  }
  protected receive(data: Buffer) {
    const message = JSON.parse(data.toString('utf8'));
    const type = message?.type;
    if (type === 'error') return this.fail(speechTransportError('OpenAI 语音识别失败，请检查服务权限和模型后重试。',
      providerFailure(message.error?.code ?? message.error?.type)));
    if (type === 'session.updated') {
      if (!this.ready) {
        clearTimeout(this.configurationTimer);
        this.open();
      }
      return;
    }
    if (type === 'input_audio_buffer.committed') {
      if (!this.ended) return;
      const item = this.item(message.item_id);
      if ((this.liveItem && this.liveItem !== item) || (this.committedItem && this.committedItem !== item)) throw Error();
      this.committedItem = item;
      this.finishItem();
      return;
    }
    if (!['conversation.item.input_audio_transcription.delta', 'conversation.item.input_audio_transcription.completed',
      'conversation.item.input_audio_transcription.failed'].includes(type)) return;
    if (!this.ready) throw Error();
    const item = this.item(message.item_id);
    if ((this.committedItem && this.committedItem !== item) ||
      (type.endsWith('.delta') && this.liveItem && this.liveItem !== item)) return;
    if (type.endsWith('.delta')) {
      if (typeof message.delta !== 'string') throw Error();
      this.liveItem = item;
      this.text = transcriptText(this.text, message.delta);
      if (Buffer.byteLength(this.text) + this.completedBytes > maximumResponseBytes) throw Error();
      this.partial(this.text);
      return;
    }
    const text = type.endsWith('.failed') ? null : message.transcript;
    if (text !== null && typeof text !== 'string') throw Error();
    this.completedBytes += Buffer.byteLength(item) + (text === null ? 0 : Buffer.byteLength(text));
    if (Buffer.byteLength(this.text) + this.completedBytes > maximumResponseBytes ||
      (!this.completed.has(item) && this.completed.size >= 8)) throw Error();
    this.completed.set(item, text);
    this.finishItem();
  }
}

/** FunASR runtime in 2pass mode: online pieces are appended, an offline result replaces them. */
class FunAsrStream extends SocketStream {
  private offline = '';
  private online = '';
  private finalText?: string;
  private idle?: NodeJS.Timeout;
  constructor(access: StreamAccess, partial: Partial, signal: AbortSignal) {
    // 60 ms per send, as in FunASR's reference client for chunk_size [5, 10, 5].
    super(access, partial, 1920, signal);
    void this.result.finally(() => clearTimeout(this.idle)).catch(() => {});
  }
  protected start() {
    this.send(JSON.stringify({
      mode: '2pass', wav_name: 'voxcue', wav_format: 'pcm', is_speaking: true,
      chunk_size: [5, 10, 5], chunk_interval: 10, audio_fs: 16000, itn: true,
    }));
    this.open();
  }
  protected deliver(audio: Buffer, last: boolean) {
    if (audio.length) this.send(audio);
    if (last) this.send(JSON.stringify({ is_speaking: false }));
  }
  protected receive(data: Buffer) {
    const message = JSON.parse(data.toString('utf8'));
    // FunASR sends this acknowledgement when all offline segments were already
    // returned during streaming. Never promote an unfinished online draft.
    if (message?.mode === undefined && message?.is_final === true && message?.text === '') {
      if (this.ended && !this.online) this.done(this.offline);
      return;
    }
    const text = typeof message?.text === 'string' ? message.text : '';
    const offline = message?.mode === '2pass-offline' || message?.mode === 'offline';
    if (offline) {
      this.offline = transcriptText(this.offline, text);
      this.online = '';
    } else this.online = transcriptText(this.online, text);
    const current = transcriptText(this.offline, this.online);
    this.partial(current);
    // Online is_final only ends an online chunk. Server VAD may also finish an
    // offline segment before the local sentence has ended; neither retires it.
    if (!this.ended) return;
    if (offline) this.finalText = current;
    if (offline && message?.is_final === true) return this.done(this.finalText!);
    // Servers differ in whether they mark the last offline result; settle shortly after it.
    clearTimeout(this.idle);
    if (offline)
      this.idle = setTimeout(() => this.done(this.finalText!), 1200);
  }
  protected closed(code: number) {
    if ((code === 1000 || code === 1005) && this.finalText !== undefined) this.done(this.finalText);
    else super.closed(code);
  }
}

/** Model Studio real-time recognition (`run-task` / `finish-task`). */
class DashScopeStream extends SocketStream {
  private readonly task = randomUUID().replaceAll('-', '');
  private committed = '';
  private current = '';
  constructor(private access: StreamAccess, partial: Partial, signal: AbortSignal, usage?: Usage) {
    super(access, partial, 3200, signal, usage);
  }
  protected start() {
    this.send(JSON.stringify({
      header: { action: 'run-task', task_id: this.task, streaming: 'duplex' },
      payload: {
        task_group: 'audio', task: 'asr', function: 'recognition', model: this.access.model,
        parameters: { format: 'pcm', sample_rate: 16000 }, input: {},
      },
    }));
  }
  protected deliver(audio: Buffer, last: boolean) {
    if (audio.length) this.sendAudio(audio, audio);
    if (last) this.send(JSON.stringify({
      header: { action: 'finish-task', task_id: this.task, streaming: 'duplex' }, payload: { input: {} },
    }));
  }
  protected receive(data: Buffer) {
    const message = JSON.parse(data.toString('utf8'));
    const event = message?.header?.event;
    if (event === 'task-started') return this.open();
    if (event === 'task-failed') {
      const code = typeof message.header.error_code === 'string' ? message.header.error_code.slice(0, 64) : '';
      return this.fail(speechTransportError(`阿里云百炼语音识别失败${code ? `（${code}）` : ''}。`, providerFailure(code)));
    }
    if (event === 'task-finished') return this.done(transcriptText(this.committed, this.current));
    const sentence = message?.payload?.output?.sentence;
    if (event !== 'result-generated' || !sentence || sentence.heartbeat) return;
    const text = typeof sentence.text === 'string' ? sentence.text : '';
    if (sentence.sentence_end) {
      this.committed = transcriptText(this.committed, text);
      this.current = '';
    } else this.current = text;
    this.partial(transcriptText(this.committed, this.current));
  }
}

/** Volcengine big-model streaming recognition: 4-byte header, big-endian sizes, gzip payloads. */
class VolcengineStream extends SocketStream {
  private text = '';
  constructor(access: StreamAccess, partial: Partial, signal: AbortSignal, usage?: Usage) {
    super(access, partial, 6400, signal, usage);
  }
  private frame(type: number, flags: number, serialization: number, payload: Buffer) {
    const body = gzipSync(payload);
    const header = Buffer.from([0x11, (type << 4) | flags, (serialization << 4) | 0x01, 0x00]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    return Buffer.concat([header, size, body]);
  }
  protected start() {
    this.send(this.frame(0b0001, 0, 0b0001, Buffer.from(JSON.stringify({
      user: { uid: 'voxcue' },
      audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
      request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true, result_type: 'full' },
    }))));
    this.open();
  }
  protected deliver(audio: Buffer, last: boolean) {
    this.sendAudio(this.frame(0b0010, last ? 0b0010 : 0, 0, audio), audio);
  }
  protected receive(data: Buffer) {
    const headerSize = (data[0] & 0x0f) * 4;
    const type = data[1] >> 4;
    const flags = data[1] & 0x0f;
    const gzip = (data[2] & 0x0f) === 0x01;
    let offset = headerSize + (flags & 0b0001 ? 4 : 0);
    if (type === 0b1111) {
      const code = data.readUInt32BE(offset);
      offset += 4;
      const size = data.readUInt32BE(offset);
      offset += 4;
      if (size !== data.length - offset) throw Error('Invalid speech payload size');
      return this.fail(Error(`火山引擎语音识别失败（${code}）。`));
    }
    if (type !== 0b1001) return;
    const size = data.readUInt32BE(offset);
    offset += 4;
    if (size !== data.length - offset) throw Error('Invalid speech payload size');
    let payload = data.subarray(offset);
    if (gzip && payload.length) payload = gunzipSync(payload, { maxOutputLength: maximumResponseBytes });
    const result = payload.length ? JSON.parse(payload.toString('utf8'))?.result : undefined;
    if (typeof result?.text === 'string') {
      this.text = result.text;
      this.partial(this.text);
    }
    if (flags & 0b0010) this.done(this.text);
  }
}

export function openRemoteStream(access: StreamAccess, partial: Partial, signal: AbortSignal, usage?: Usage): RemoteStream {
  if (access.protocol === 'openai') return new OpenAiStream(access, partial, signal, usage);
  if (access.protocol === 'funasr') return new FunAsrStream(access, partial, signal);
  if (access.protocol === 'dashscope') return new DashScopeStream(access, partial, signal, usage);
  if (access.protocol === 'volcengine') return new VolcengineStream(access, partial, signal, usage);
  throw Error('该语音服务不支持流式识别。');
}

/** A sentence of silence proves the endpoint, protocol and credentials without content. */
export async function verifyRemoteSpeech(access: StreamAccess, signal: AbortSignal, fetcher?: typeof fetch) {
  const silence = new Float32Array(8000);
  if (access.protocol === 'sentence')
    return void await transcribeSentence(access, silence, signal, fetcher);
  // An idle FunASR server may not answer silence at all; the handshake shows it is reachable.
  if (access.protocol === 'funasr') return verifyRemoteSpeechHandshake(access, signal);
  const stream = openRemoteStream(access, () => {}, signal);
  stream.push(silence);
  try {
    await stream.finish();
  } catch (error) {
    // A valid request may refuse silence as empty audio; invalid request parameters must still fail.
    if (access.protocol === 'volcengine' && error instanceof Error && /（45000002）/.test(error.message)) return;
    throw error;
  }
}

/** Checks WebSocket reachability and its token without sending audio or creating a task. */
export function verifyRemoteSpeechHandshake(access: Pick<StreamAccess, 'url' | 'token' | 'connect'>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const socket = (access.connect ?? nodeSpeechSocket)(access.url,
      access.token ? { authorization: 'Bearer ' + access.token } : {}, 'binary');
    let settled = false;
    const abort = () => settle(Error('语音识别已取消。'));
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      socket.terminate();
      if (error) reject(error);
      else resolve();
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    socket.on('open', () => settle());
    socket.on('unexpected-response', (_request, response) => settle(Error(handshakeFailure(response.statusCode))));
    socket.on('error', () => settle(Error(handshakeFailure())));
    socket.on('close', () => settle(Error(handshakeFailure())));
  });
}
