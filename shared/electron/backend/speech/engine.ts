import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AudioSource, SpeechEvent, SpeechSegment, RemoteSpeechFailure, SpeechServerAccess, SpeechTransferSample } from '../../contracts/speech';
import { SampleBuffer } from './buffer';
import { verifyModel, paraformerFiles } from './models';
import { speechSegmentationSilenceMs } from '../../contracts/speechSettings';
import { transcribeSentence } from '../selfHosted/transcription';
import { openRemoteStream, type RemoteStream, type RemoteSpeechUsage } from './remote';
import { workerSentence, workerSpeechSocket } from './networkPort';
// Official JS package has JSDoc, but no TypeScript declarations. Keep it inside this adapter.
const sherpa = require('sherpa-onnx-node');
const preRollSamples = 8000; // 500ms at 16kHz, covering VAD confirmation latency after short sounds.
const remoteResultTimeoutMs = 30000;
const remoteBacklogMs = 30000;
type PendingUpload = { abort: AbortController; startMs: number; audioMs: number };
export class SpeechEngine {
  private recognizer: any;
  private sources = new Map<AudioSource, any>();
  // Remote mode keeps each source's sentences in order while their results arrive.
  private uploads = new Map<AudioSource, Promise<void>>();
  private pendingUploads = new Map<AudioSource, Set<PendingUpload>>();
  private meteredStreams = new Set<Promise<string>>();
  private readonly lifetime = new AbortController();
  inferenceMs = 0;
  audioMs = 0;
  constructor(
    directory: string,
    private emit: (event: SpeechEvent) => void,
    /** Remote recognition: the local VAD splits speech; each sentence is uploaded or streamed. */
    private remote?: SpeechServerAccess & { networkId?: string },
    private vadModel = path.join(directory, 'silero_vad.onnx'),
  ) {
    if (remote) return;
    verifyModel(directory, paraformerFiles, 'Paraformer');
    this.recognizer = new sherpa.OnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        paraformer: {
          encoder: path.join(directory, 'encoder.int8.onnx'),
          decoder: path.join(directory, 'decoder.int8.onnx'),
        },
        tokens: path.join(directory, 'tokens.txt'),
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
    });
  }
  private source(source: AudioSource, rate: number, timestamp: number) {
    let s = this.sources.get(source);
    if (s && s.rate !== rate) throw Error('音频采样率已变化，请重新开始采集。');
    if (!s) {
      s = {
        rate,
        resampler: new sherpa.LinearResampler(rate, 16000),
        buffer: new SampleBuffer(32000),
        preRoll: new SampleBuffer(preRollSamples),
        vad: new sherpa.Vad(
          {
            sileroVad: {
              model: this.vadModel,
              threshold: 0.5,
              minSpeechDuration: 0.25,
              minSilenceDuration: speechSegmentationSilenceMs / 1000,
              windowSize: 512,
              maxSpeechDuration: 20,
            },
            sampleRate: 16000,
            numThreads: 1,
            debug: false,
          },
          30,
        ),
        stream: undefined,
        id: randomUUID(),
        samples: 0,
        origin: timestamp,
        start: timestamp,
        active: false,
        text: '',
        lastEmit: 0,
      };
      this.sources.set(source, s);
    }
    return s;
  }
  feed(source: AudioSource, samples: Float32Array, rate: number, timestamp: number) {
    const started = performance.now();
    const s = this.source(source, rate, timestamp);
    const converted = s.resampler.resample(samples);
    s.buffer.push(converted);
    while (s.buffer.length >= 512) {
      const frame = s.buffer.take(512);
      s.samples += 512;
      const end = s.origin + s.samples / 16;
      s.vad.acceptWaveform(frame);
      const detected = s.vad.isDetected();
      if (detected && !s.active) {
        // Unconfirmed input must not leave lexical state in the next turn.
        // Retain bounded history plus this onset frame so VAD's confirmation
        // delay does not cut the opening syllable from the new ASR stream.
        const history = s.preRoll.take(s.preRoll.length);
        s.start = Math.max(s.origin, end - (history.length + frame.length) / 16);
        s.latestSpeechId = s.id;
        if (this.remote?.protocol === 'sentence') s.audio = history.length ? [history.slice()] : [];
        else if (this.remote) {
          s.stream = this.openStream(source, s);
          if (history.length) s.stream.push(history);
        } else {
          s.stream = this.recognizer.createStream();
          if (history.length) s.stream.acceptWaveform({ sampleRate: 16000, samples: history });
        }
        s.active = true;
        this.emit({ type: 'speech-start', source });
      }
      if (s.active && this.remote?.protocol === 'sentence') s.audio.push(frame.slice());
      else if (s.active && this.remote) s.stream.push(frame);
      else if (s.active) {
        s.stream.acceptWaveform({ sampleRate: 16000, samples: frame });
        while (this.recognizer.isReady(s.stream)) this.recognizer.decode(s.stream);
        const text = String(this.recognizer.getResult(s.stream).text ?? '').trim();
        if (text && text !== s.text && end - s.lastEmit >= 150) {
          s.text = text;
          s.lastEmit = end;
          this.emit({
            type: 'segment',
            segment: { id: s.id, source, text, final: false, startMs: s.start, endMs: end },
          });
        }
      } else {
        const expired = s.preRoll.length + frame.length - s.preRoll.capacity;
        if (expired > 0) s.preRoll.take(expired);
        s.preRoll.push(frame);
      }
      if (s.active && (!detected || end - s.start >= 20000))
        this.finalize(source, s, detected ? 'limit' : 'silence');
      // VAD owns activation; its completed-segment queue is not another ASR feed.
      while (!s.vad.isEmpty()) s.vad.pop();
      if (end - s.lastActivity >= 200 || s.lastActivity === undefined) {
        let power = 0;
        for (const n of frame) power += n * n;
        this.emit({
          type: 'activity',
          source,
          speaking: detected,
          level: Math.sqrt(power / frame.length),
        });
        s.lastActivity = end;
      }
    }
    this.audioMs += (samples.length / rate) * 1000;
    this.inferenceMs += performance.now() - started;
  }
  processedThrough(source: AudioSource): number | undefined {
    const state = this.sources.get(source);
    if (!state) return undefined;
    let through = state.origin + state.samples / 16;
    for (const pending of this.pendingUploads.get(source) ?? [])
      through = Math.min(through, pending.startMs);
    return through;
  }
  canSwitch(source: AudioSource) {
    const state = this.sources.get(source);
    return !this.pendingUploads.get(source)?.size &&
      (!state || (!state.active && !state.vad.isDetected()));
  }
  private openStream(source: AudioSource, s: any): RemoteStream {
    const id = s.id;
    const startMs = s.start;
    const generation = s.remoteGeneration ?? 0;
    let shown = 0;
    const partial = (text: string) => {
      const now = performance.now();
      if (!text || this.lifetime.signal.aborted || generation !== (s.remoteGeneration ?? 0) || now - shown < 150) return;
      shown = now;
      this.emit({
        type: 'segment',
        segment: { id, source, text, final: false, startMs, endMs: s.origin + s.samples / 16 },
      });
    };
    const { networkId, usage } = this.remote!;
    const access = networkId ? { ...this.remote!, connect: () => workerSpeechSocket(networkId) } : this.remote!;
    if (!usage) return openRemoteStream(access, partial, this.lifetime.signal);
    const report = (value: RemoteSpeechUsage) => this.emit({ type: 'usage', usage: { ...usage, ...value } });
    const { measurementId } = usage;
    if (measurementId) report.transfer = (sample: SpeechTransferSample) =>
      this.emit({ type: 'api-transfer-meter', measurementId, sample });
    const stream = openRemoteStream(access, partial, this.lifetime.signal, report);
    const { result } = stream;
    this.meteredStreams.add(result);
    const settled = () => this.meteredStreams.delete(result);
    void result.then(settled, settled);
    return stream;
  }
  bindMeasurement(measurementId?: string) {
    // Each existing socket holds its own usage object. Only future sentences see this owner.
    if (this.remote?.usage) this.remote.usage = { ...this.remote.usage, measurementId };
  }
  private cancelUploads(source: AudioSource) {
    const state = this.sources.get(source);
    if (state) state.remoteGeneration = (state.remoteGeneration ?? 0) + 1;
    for (const pending of this.pendingUploads.get(source) ?? []) pending.abort.abort();
    this.pendingUploads.delete(source);
    this.uploads.delete(source);
  }
  private upload(source: AudioSource, s: any, reason: SpeechSegment['reason']) {
    const endMs = s.origin + s.samples / 16;
    const pending = this.pendingUploads.get(source) ?? new Set<PendingUpload>();
    const audioMs = Math.max(0, endMs - s.start);
    if ([...pending].reduce((sum, task) => sum + task.audioMs, audioMs) > remoteBacklogMs) {
      this.cancelUploads(source);
      (s.stream as RemoteStream | undefined)?.abort();
      this.emit({ type: 'gap', source, message: '语音服务转写积压，未完成片段已丢弃，请检查网络或更换语音服务。' });
      s.audio = undefined;
      s.stream = undefined;
      s.preRoll = new SampleBuffer(preRollSamples);
      s.id = randomUUID();
      s.active = false;
      return;
    }
    const task: PendingUpload = { abort: new AbortController(), startMs: s.start, audioMs };
    // Include queueing in the deadline, so stopping waits for at most one result budget.
    const signal = AbortSignal.any([this.lifetime.signal, task.abort.signal, AbortSignal.timeout(remoteResultTimeoutMs)]);
    let recognize: () => Promise<string>;
    let abortStream: (() => void) | undefined;
    if (this.remote!.protocol === 'sentence') {
      const parts: Float32Array[] = s.audio ?? [];
      const samples = new Float32Array(parts.reduce((total, part) => total + part.length, 0));
      let offset = 0;
      for (const part of parts) {
        samples.set(part, offset);
        offset += part.length;
      }
      const { url, token, model, networkId } = this.remote!;
      recognize = () => networkId
        ? workerSentence(networkId, samples, signal)
        : transcribeSentence({ url, token, model }, samples, signal);
    } else {
      // End the stream now; only the published order waits for earlier sentences.
      const stream = s.stream as RemoteStream;
      abortStream = () => stream.abort();
      signal.addEventListener('abort', abortStream, { once: true });
      const result = stream.finish();
      void result.catch(() => {});
      recognize = () => result;
    }
    const segment = {
      id: s.id, source, final: true, startMs: s.start, endMs, reason,
    } as const;
    pending.add(task);
    this.pendingUploads.set(source, pending);
    const previous = this.uploads.get(source) ?? Promise.resolve();
    const next = previous.then(async () => {
      const started = performance.now();
      try {
        signal.throwIfAborted();
        const text = await recognize();
        signal.throwIfAborted();
        this.emit({ type: 'segment', segment: {
          ...segment, text,
          // A later speech-start has already cancelled this sentence's silence gate.
          // Its delayed final must not re-arm that older deadline during the next turn.
          ...(reason === 'silence' && s.latestSpeechId === segment.id
            ? { silenceStartMs: endMs - speechSegmentationSilenceMs } : {}),
        } });
      } catch (error) {
        if (this.lifetime.signal.aborted || task.abort.signal.aborted) return;
        this.emit({ type: 'gap', source, segmentId: segment.id,
          failure: signal.aborted ? 'timeout' : (error as { speechFailure?: RemoteSpeechFailure } | null)?.speechFailure ?? 'provider',
          message: signal.aborted
          ? '语音服务在 30 秒内没有返回识别结果。'
          : error instanceof Error ? error.message : '语音服务识别失败。' });
      } finally {
        if (abortStream) signal.removeEventListener('abort', abortStream);
        pending.delete(task);
        if (!pending.size && this.pendingUploads.get(source) === pending)
          this.pendingUploads.delete(source);
        this.inferenceMs += performance.now() - started;
      }
    });
    this.uploads.set(source, next);
    s.audio = undefined;
    s.stream = undefined;
    s.preRoll = new SampleBuffer(preRollSamples);
    s.id = randomUUID();
    s.active = false;
  }
  private finalize(source: AudioSource, s: any, reason: SpeechSegment['reason']) {
    if (this.remote) {
      if (s.active) this.upload(source, s, reason);
      return;
    }
    if (!s.active || !s.stream) return;
    s.stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(6400) });
    s.stream.inputFinished();
    while (this.recognizer.isReady(s.stream)) this.recognizer.decode(s.stream);
    const text = String(this.recognizer.getResult(s.stream).text ?? '').trim();
    // An empty final retracts a partial already shown for this stream.
    if (text || s.text)
      this.emit({
        type: 'segment',
        segment: {
          id: s.id,
          source,
          text,
          final: true,
          startMs: s.start,
          endMs: s.origin + s.samples / 16,
          reason,
          ...(reason === 'silence'
            ? { silenceStartMs: s.origin + s.samples / 16 - speechSegmentationSilenceMs }
            : {}),
        },
      });
    s.stream = undefined;
    s.preRoll = new SampleBuffer(preRollSamples);
    s.id = randomUUID();
    s.active = false;
    s.text = '';
    s.lastEmit = 0;
  }
  async flush(reason: 'stop' | 'pause') {
    for (const [source, s] of this.sources) {
      const tail = s.resampler.flush(new Float32Array());
      s.buffer.push(tail);
      if (s.active && s.buffer.length) {
        const rest = s.buffer.take(s.buffer.length);
        if (this.remote?.protocol === 'sentence') s.audio.push(rest.slice());
        else if (this.remote) s.stream.push(rest);
        else s.stream.acceptWaveform({ sampleRate: 16000, samples: rest });
      }
      this.finalize(source, s, reason);
    }
    this.sources.clear();
    // The tail is complete only after every queued sentence has an answer.
    await Promise.all(this.uploads.values());
    this.uploads.clear();
  }
  async close() {
    this.lifetime.abort();
    // Includes unfinished speech and discarded sources outside the upload queue.
    // Each socket bounds its own cancellation barrier to 500 ms.
    await Promise.allSettled(this.meteredStreams);
  }
  discontinuity(source: AudioSource) {
    const state = this.sources.get(source);
    if (this.remote) this.cancelUploads(source);
    if (state) this.finalize(source, state, 'discontinuity');
    // A fresh resampler/VAD/ASR stream prevents joining across missing audio.
    this.sources.delete(source);
  }
  discard(source: AudioSource) {
    // Soft mute is a privacy boundary, not a request to decode the old tail.
    if (this.remote) this.cancelUploads(source);
    (this.sources.get(source)?.stream as RemoteStream | undefined)?.abort?.();
    this.sources.delete(source);
  }
}
