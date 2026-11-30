import { afterEach, expect, it, vi } from 'vitest';
import { SpeechEngine } from '../../electron/backend/speech/engine';
import { SampleBuffer } from '../../electron/backend/speech/buffer';
import { RecognitionRouter } from '../../electron/backend/speech/recognition';
import type { RecognizerPort } from '../../electron/backend/speech/recognizer';
import type { AudioSource, RemoteSpeechProtocol, SpeechEvent, SpeechServerAccess } from '../../electron/contracts/speech';
import { AutomaticQuestionGate, QuestionBuffer } from '../../src/services/speech';
import { transcribeSentence } from '../../electron/backend/selfHosted/transcription';
import { openRemoteStream } from '../../electron/backend/speech/remote';

vi.mock('../../electron/backend/speech/models', () => ({ verifyModel() {}, paraformerFiles: [] }));
vi.mock('../../electron/backend/selfHosted/transcription', () => ({ transcribeSentence: vi.fn() }));
vi.mock('../../electron/backend/speech/remote', () => ({ openRemoteStream: vi.fn() }));
const engines: SpeechEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function deferred() {
  let resolve!: (text: string) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  return { result, resolve, reject };
}
async function settle() {
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
}
function controlledStream(partial: (text: string) => void) {
  const pending = deferred();
  return { ...pending, partial, push: vi.fn((_samples: Float32Array) => {}),
    finish: vi.fn(() => pending.result), abort: vi.fn(() => pending.reject(Error('cancelled'))) };
}
function fixture(onEvent: (event: SpeechEvent) => void = () => {}, protocol: RemoteSpeechProtocol = 'sentence', usage?: SpeechServerAccess['usage']) {
  const requests: Array<ReturnType<typeof deferred> & { signal: AbortSignal }> = [];
  const streams: Array<ReturnType<typeof controlledStream> & { signal: AbortSignal;
    usage?: (report: { id: string; audioMs: number }) => void }> = [];
  vi.mocked(openRemoteStream).mockImplementation((_access, partial, signal, report) => {
    const stream = { ...controlledStream(partial), signal, usage: report };
    streams.push(stream);
    void stream.result.catch(() => {});
    return stream;
  });
  vi.mocked(transcribeSentence).mockImplementation(async (_server, _samples, signal) => {
    const request = { ...deferred(), signal };
    requests.push(request);
    const abort = () => request.reject(Error('cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    try { return await request.result; }
    finally { signal.removeEventListener('abort', abort); }
  });
  const events: SpeechEvent[] = [];
  const engine = new SpeechEngine('synthetic', event => { events.push(event); onEvent(event); }, {
    protocol, url: 'http://127.0.0.1:1', token: '', name: 'Synthetic',
    ...(protocol === 'openai' ? { model: 'gpt-live-transcribe' } : {}),
    ...(usage ? { usage } : {}),
  });
  engines.push(engine);
  const addSource = (source: AudioSource, id: string) => {
    const state = {
      rate: 16000, origin: 1000, samples: 0, start: 1000, active: false,
      id, text: '', lastEmit: 0, detected: false,
      buffer: new SampleBuffer(32000), preRoll: new SampleBuffer(8000),
      resampler: { resample: (samples: Float32Array) => samples, flush: () => new Float32Array() },
      vad: { acceptWaveform() {}, isDetected: () => state.detected, isEmpty: () => true },
    };
    (engine as any).sources.set(source, state);
    const feed = (detected: boolean, frames = 1) => {
      state.detected = detected;
      for (let frame = 0; frame < frames; frame++)
        engine.feed(source, new Float32Array(512), 16000, state.origin + state.samples / 16);
    };
    return { state, feed };
  };
  const { state, feed } = addSource('system', 'first');
  const finals = () => events.flatMap(event => event.type === 'segment' && event.segment.final ? [event.segment] : []);
  return { engine, state, requests, streams, events, feed, finals, addSource };
}

it('only creates remote usage sinks for explicitly attributed API requests', () => {
  const f = fixture(() => {}, 'openai');
  f.feed(false, 4);
  expect(f.streams).toEqual([]);
  f.feed(true);
  expect(f.streams).toHaveLength(1);
  expect(f.streams[0].usage).toBeUndefined();
  expect(f.events.some(event => event.type === 'usage')).toBe(false);
});

it('attributes both audio lanes and each new sentence to its captured provider and region', async () => {
  const tag = { session: 'synthetic-session', provider: 'aliyun' as const, region: 'singapore' as const, measurementId: 'first-owner' };
  const f = fixture(() => {}, 'dashscope', tag);
  const microphone = f.addSource('microphone', 'mic-first');
  f.feed(false, 3);
  expect(f.events.some(event => event.type === 'usage')).toBe(false);
  f.feed(true);
  microphone.feed(true);
  const [system, mic] = f.streams;
  f.engine.bindMeasurement('resumed-owner');
  system.usage!({ id: 'system-request', audioMs: 200 });
  mic.usage!({ id: 'mic-request', audioMs: 100 });
  f.feed(false);
  microphone.feed(false);
  system.resolve('系统问题');
  mic.resolve('麦克风问题');
  await settle();
  f.feed(true);
  f.streams[2].usage!({ id: 'next-system-request', audioMs: 64 });
  expect(f.streams).toHaveLength(3);
  expect(f.events.filter(event => event.type === 'usage')).toEqual([
    { type: 'usage', usage: { ...tag, id: 'system-request', audioMs: 200 } },
    { type: 'usage', usage: { ...tag, id: 'mic-request', audioMs: 100 } },
    { type: 'usage', usage: { ...tag, measurementId: 'resumed-owner', id: 'next-system-request', audioMs: 64 } },
  ]);
});

it('retains cancelled request usage on its original session while blocking its late transcript', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const tag = { session: 'old-session', provider: 'aliyun' as const, region: 'beijing' as const };
  const next = { session: 'next-session', provider: 'aliyun' as const, region: 'singapore' as const };
  const f = fixture(() => {}, 'dashscope', tag);
  f.feed(true);
  const old = f.streams[0];
  old.abort.mockImplementation(() => {});
  f.feed(false);
  await settle();
  f.engine.discard('system');
  (f.engine as any).remote.usage = next;
  const fresh = f.addSource('system', 'new-source');
  fresh.feed(true);
  old.partial('取消后不允许写回');
  old.resolve('取消后不允许提交');
  old.usage!({ id: 'cancelled-request', audioMs: 128 });
  await settle();
  f.engine.close();
  f.streams[1].usage!({ id: 'closed-request', audioMs: 32 });
  f.streams[1].partial('关闭后不允许写回');
  expect(f.finals()).toEqual([]);
  expect(f.events.some(event => event.type === 'segment')).toBe(false);
  expect(f.events.filter(event => event.type === 'usage')).toEqual([
    { type: 'usage', usage: { ...tag, id: 'cancelled-request', audioMs: 128 } },
    { type: 'usage', usage: { ...next, id: 'closed-request', audioMs: 32 } },
  ]);
});

it('pushes OpenAI audio and publishes partial text while local speech is still active', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const f = fixture(() => {}, 'openai');
  f.feed(false, 3);
  f.feed(true, 2);
  expect(f.state.active).toBe(true);
  expect(f.streams).toHaveLength(1);
  const stream = f.streams[0];
  expect(openRemoteStream).toHaveBeenLastCalledWith(expect.objectContaining({
    protocol: 'openai', model: 'gpt-live-transcribe',
  }), expect.any(Function), stream.signal);
  expect(stream.push.mock.calls.map(([samples]) => samples.length)).toEqual([1536, 512, 512]);
  expect(stream.finish).not.toHaveBeenCalled();
  stream.partial('还在讲话时的文字');
  expect(f.events).toContainEqual({ type: 'segment', segment: {
    id: 'first', source: 'system', text: '还在讲话时的文字', final: false, startMs: 1000, endMs: 1160,
  } });
  expect(f.finals()).toEqual([]);
  f.feed(false);
  await settle();
  expect(stream.finish).toHaveBeenCalledOnce();
  expect(f.engine.canSwitch('system')).toBe(false);
  expect(f.engine.processedThrough('system')).toBe(1000);
  stream.resolve('断句后的完整问题');
  await settle();
  expect(f.finals()).toMatchObject([{ id: 'first', source: 'system', text: '断句后的完整问题', reason: 'silence' }]);
  expect(f.engine.canSwitch('system')).toBe(true);
  expect(f.requests).toEqual([]);
});

it('isolates OpenAI source cancellation from live speech and rejects late results after a new generation', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const f = fixture(() => {}, 'openai');
  const microphone = f.addSource('microphone', 'microphone-first');
  f.feed(true);
  microphone.feed(true);
  const [old, mic] = f.streams;
  // Emulate a transport completing after cancellation to exercise the engine's owner guard.
  old.abort.mockImplementation(() => {});
  f.feed(false);
  microphone.feed(false);
  await settle();
  f.engine.discard('system');
  expect(old.abort).toHaveBeenCalledOnce();
  expect(mic.abort).not.toHaveBeenCalled();
  expect(f.engine.canSwitch('microphone')).toBe(false);
  const fresh = f.addSource('system', 'system-new');
  fresh.feed(true);
  clock.mockReturnValue(2000);
  old.partial('旧请求不得回写');
  mic.partial('独立麦克风的临时文字');
  f.streams[2].partial('新一轮的临时文字');
  old.resolve('旧请求不得提交');
  await settle();
  expect(f.finals()).toEqual([]);
  expect(f.events.filter(event => event.type === 'segment').map(event => event.segment.text))
    .toEqual(['独立麦克风的临时文字', '新一轮的临时文字']);
  fresh.feed(false);
  mic.resolve('麦克风完整句');
  f.streams[2].resolve('新的系统问题');
  await settle();
  expect(f.finals()).toMatchObject([
    { id: 'microphone-first', source: 'microphone', text: '麦克风完整句' },
    { id: 'system-new', source: 'system', text: '新的系统问题' },
  ]);
  expect(f.events.some(event => event.type === 'gap')).toBe(false);
  const count = f.events.length;
  f.engine.close();
  clock.mockReturnValue(3000);
  mic.partial('关闭后不得回写');
  f.streams[2].partial('关闭后不得回写');
  expect(f.streams.every(stream => stream.signal.aborted)).toBe(true);
  expect(f.events).toHaveLength(count);
});

it('freezes recognition progress and safe handoff until remote final text is delivered', async () => {
  const f = fixture();
  f.feed(true);
  f.feed(false);
  await settle();
  expect(f.requests).toHaveLength(1);
  f.feed(false, 40);
  expect(f.engine.processedThrough('system')).toBe(1000);
  expect(f.engine.canSwitch('system')).toBe(false);
  f.requests[0].resolve('第一句');
  await settle();
  expect(f.finals()).toMatchObject([{ text: '第一句', silenceStartMs: 564 }]);
  f.feed(false);
  expect(f.engine.processedThrough('system')).toBe(f.state.origin + f.state.samples / 16);
  expect(f.engine.canSwitch('system')).toBe(true);
});

it('publishes an empty remote final to retract its partial and does not stall the next sentence', async () => {
  const f = fixture();
  f.feed(true);
  f.feed(false);
  await settle();
  f.requests[0].resolve('');
  await settle();
  expect(f.finals()).toMatchObject([{ id: 'first', text: '', final: true }]);
  expect(f.engine.canSwitch('system')).toBe(true);
  f.feed(true);
  f.feed(false);
  await settle();
  f.requests[1].resolve('新的完整句');
  await settle();
  expect(f.finals().map(segment => segment.text)).toEqual(['', '新的完整句']);
});

it('identifies a failed older stream while a newer sentence already has live partial text', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
  const f = fixture(() => {}, 'funasr');
  f.feed(true);
  f.streams[0].partial('旧句的临时字');
  f.feed(false);
  await settle();
  f.feed(true);
  clock.mockReturnValue(2000);
  f.streams[1].partial('新句的临时字');
  const newer = f.events.find(event => event.type === 'segment' && event.segment.text === '新句的临时字');
  expect(newer).toBeDefined();
  f.streams[0].reject(Error('合成服务失败'));
  await settle();
  expect(f.events.find(event => event.type === 'gap')).toMatchObject({ segmentId: 'first', source: 'system' });
  f.feed(false);
  f.streams[1].resolve('新句的完整问题');
  await settle();
  expect(f.finals()).toMatchObject([{ text: '新句的完整问题' }]);
});

it.each(['sentence', 'openai'] as const)('%s does not re-arm a delayed old sentence and submits the complete question once', async protocol => {
  const gate = new AutomaticQuestionGate();
  const questions = new QuestionBuffer();
  const submitted: string[] = [];
  const f = fixture(event => {
    if (event.type === 'speech-start') gate.cancel();
    if (event.type === 'segment' && questions.add(event.segment)) gate.final(event.segment);
    if (gate.ready()) { submitted.push(questions.consume('system')); gate.cancel(); }
  }, protocol);
  const recognitions = protocol === 'sentence' ? f.requests : f.streams;
  const progress = () => {
    gate.progress({ type: 'audio-progress', source: 'system', pending: false,
      processedThroughMs: f.engine.processedThrough('system') });
    if (gate.ready()) { submitted.push(questions.consume('system')); gate.cancel(); }
  };
  f.feed(true, 20);
  f.feed(false);
  await settle();
  f.feed(false, 40);
  f.feed(true, 20);
  progress();
  recognitions[0].resolve('请介绍项目');
  await settle();
  expect(f.finals()[0].silenceStartMs).toBeUndefined();
  progress();
  expect(submitted).toEqual([]);
  f.feed(false);
  await settle();
  expect(recognitions).toHaveLength(2);
  f.feed(false, 40);
  progress();
  recognitions[1].resolve('以及你的职责');
  await settle();
  expect(submitted).toEqual([]);
  f.feed(false);
  progress();
  expect(submitted).toEqual(['请介绍项目 以及你的职责']);
  progress();
  expect(submitted).toHaveLength(1);
});

it('a staged recognizer waits for pending remote text, then hands off on the next silent packet', async () => {
  const events: SpeechEvent[] = [];
  const f = fixture(event => events.push(event));
  const current: RecognizerPort = {
    metadata: {}, healthy: true, audioMs: 0, inferenceMs: 0,
    feed: async (_source, samples) => { f.state.detected = false; f.engine.feed('system', samples, 16000, 0); },
    processedThrough: source => f.engine.processedThrough(source),
    canSwitch: source => f.engine.canSwitch(source),
    flush: reason => f.engine.flush(reason),
    discontinuity: async source => f.engine.discontinuity(source),
    discard: async source => f.engine.discard(source),
    close: vi.fn(async () => f.engine.close()),
  };
  const candidate: RecognizerPort = { ...current, feed: vi.fn(async () => {}), close: vi.fn(async () => {}) };
  const factory = vi.fn().mockResolvedValueOnce(current).mockResolvedValueOnce(candidate);
  const router = new RecognitionRouter(factory, event => events.push(event));
  try {
    await router.initialize({}, ['system']);
    f.feed(true);
    f.feed(false);
    await settle();
    let switched = false;
    const changing = router.stage({}, () => {}).then(() => { switched = true; });
    await settle();
    await router.feed('system', new Float32Array(512), 16000, 1064);
    expect(switched).toBe(false);
    expect(current.close).not.toHaveBeenCalled();
    f.requests[0].resolve('保留最后一句');
    await settle();
    await router.feed('system', new Float32Array(512), 16000, 1096);
    await changing;
    expect(f.finals()).toMatchObject([{ text: '保留最后一句' }]);
    expect(current.close).toHaveBeenCalledOnce();
    expect(events.some(event => event.type === 'gap')).toBe(false);
  } finally { await router.close(); }
});

it.each([
  { protocol: 'sentence', reason: 'pause' }, { protocol: 'sentence', reason: 'stop' },
  { protocol: 'openai', reason: 'pause' }, { protocol: 'openai', reason: 'stop' },
] as const)('$protocol flush $reason waits for the remote tail without another audio ACK', async ({ protocol, reason }) => {
  const f = fixture(() => {}, protocol);
  f.feed(true);
  let flushed = false;
  const flushing = f.engine.flush(reason).then(() => { flushed = true; });
  await settle();
  expect(flushed).toBe(false);
  (protocol === 'sentence' ? f.requests : f.streams)[0].resolve('尾句');
  await flushing;
  expect(flushed).toBe(true);
  expect(f.finals()).toMatchObject([{ text: '尾句', reason }]);
});

it('soft mute cancels queued and in-flight uploads without admitting stale text on unmute', async () => {
  const f = fixture();
  f.feed(true);
  f.feed(false);
  await settle();
  f.feed(true);
  f.feed(false);
  f.engine.discard('system');
  await settle();
  expect(f.requests[0].signal.aborted).toBe(true);
  expect(f.requests).toHaveLength(1);
  f.requests[0].resolve('不能回写');
  await settle();
  expect(f.finals()).toEqual([]);
  expect(f.events.some(event => event.type === 'gap')).toBe(false);
  expect(f.engine.canSwitch('system')).toBe(true);
});

it('bounds remote audio backlog, cancels all old work on overflow and resumes with a fresh sentence', async () => {
  const f = fixture();
  f.feed(true, 625);
  await settle();
  f.feed(true, 625);
  await settle();
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0].signal.aborted).toBe(true);
  expect(f.events.filter(event => event.type === 'gap')).toMatchObject([{ source: 'system' }]);
  expect(f.finals()).toEqual([]);
  f.feed(true);
  f.feed(false);
  await settle();
  expect(f.requests).toHaveLength(2);
  f.requests[1].resolve('恢复后的新句');
  await settle();
  expect(f.finals()).toMatchObject([{ text: '恢复后的新句' }]);
});

it('includes time spent queued in each result deadline so flush cannot multiply network timeouts', async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), ms);
    return deadline.signal;
  });
  const f = fixture();
  f.feed(true);
  f.feed(false);
  await settle();
  await vi.advanceTimersByTimeAsync(10000);
  f.feed(true);
  f.feed(false);
  let flushed = false;
  const flushing = f.engine.flush('stop').then(() => { flushed = true; });
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.requests).toHaveLength(2);
  expect(f.requests[0].signal.aborted).toBe(true);
  expect(flushed).toBe(false);
  await vi.advanceTimersByTimeAsync(10000);
  await flushing;
  expect(flushed).toBe(true);
  expect(f.requests[1].signal.aborted).toBe(true);
  expect(f.events.filter(event => event.type === 'gap')).toHaveLength(2);
  expect(f.finals()).toEqual([]);
});
