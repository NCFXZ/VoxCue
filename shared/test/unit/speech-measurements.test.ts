import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { Telemetry } from '../../electron/backend/telemetry/service';
import {
  telemetryDetailQueueFile,
  TelemetryDetailQueue,
} from '../../electron/backend/telemetry/queue';
import { SpeechMeasurements } from '../../electron/backend/speech/measurements';
import {
  isSpeechRecognitionDetail,
  isSpeechRecognitionSource,
  speechRecognitionSource,
  type SpeechRecognitionDetail,
  type SpeechMeasurementExtension,
} from '../../electron/contracts/telemetrySpeech';
import type { AudioSource, SpeechOptions } from '../../electron/contracts/speech';

it.each<{ sources: AudioSource[] }>([{ sources: ['system'] }, { sources: ['system', 'microphone'] }])(
  'keeps final attribution but drops the manual speech source throughout a pipeline failure ($sources)',
  async ({ sources }) => {
    const root = await mkdtemp(path.join(tmpdir(), 'voxcue-manual-speech-source-'));
    const service = new Telemetry({ root, platform: 'macos', version: '1.5.0' });
    const stats = new SpeechMeasurements();
    try {
      await service.settle();
      service.beginInterview();
      const id = stats.begin(service.captureDetail('interview'), {
        sources, speechModel: 'api', speechProvider: 'openai', speechApiModel: 'gpt-live-transcribe',
      }, 'start')!;
      const meter = (phase: 'running' | 'error' | 'retry') =>
        stats.meter({ type: 'recognition-meter', id, phase, audioMs: 1000, ...(phase === 'error' && { failureSource: 'system' }) });
      const ask = (automaticTranscriptId?: string) => {
        const answer = service.answer('interview', { modelId: 'gpt-5.4', speech: stats.runningSource(), automaticTranscriptId });
        answer.dispatched('openai');
        answer.first();
        answer.finish('success');
      };
      meter('running');
      service.speechState('running');
      // A dropped packet alone does not stop the recognizer on the remaining inputs.
      stats.gap({ type: 'gap', source: 'system', message: 'synthetic gap' });
      ask();
      const transcriptId = randomUUID();
      service.transcript(transcriptId, stats.currentSource(), 210);
      meter('error');
      service.speechState('error');
      ask();
      meter('retry');
      ask();
      ask(transcriptId);
      meter('running');
      service.speechState('running');
      ask();
      await service.settle();
      const queue = JSON.parse(await readFile(path.join(root, telemetryDetailQueueFile), 'utf8'));
      const actual = queue.events
        .filter(({ data }: { data: { type: string } }) => data.type === 'ai_service_usage')
        .map(({ data }: { data: { trigger: string; speech?: unknown } }) =>
        [data.trigger, Object.hasOwn(data, 'speech') ? data.speech : null]);
      const source = { source: 'openai', model: 'gpt-live-transcribe' };
      expect(actual).toEqual([['manual', source], ['manual', null], ['manual', null], ['speech_auto', source], ['manual', source]]);
    } finally {
      stats.release();
      try { await service.close(); } finally { await rm(root, { recursive: true, force: true }); }
    }
  },
);

it('owns work at activation through staged switches, bounded latency buckets and late transfer settlement', () => {
  const start = 1700000000000;
  let now = start;
  const stats = new SpeechMeasurements(
    () => now,
    () => now - start,
  );
  const events: SpeechRecognitionDetail[] = [];
  const owner = {
    interviewId: randomUUID(),
    record: (event: SpeechRecognitionDetail | SpeechMeasurementExtension) => {
      if (isSpeechRecognitionDetail(event)) events.push(structuredClone(event));
    },
  };
  const options: SpeechOptions = {
    sources: ['system'],
    speechModel: 'api',
    speechProvider: 'aliyun',
    speechApiRegion: 'singapore',
    speechApiModel: 'fun-asr-realtime',
  };
  const old = stats.begin(owner, options, 'start')!;
  now += 100;
  stats.meter({ type: 'recognition-meter', id: old, phase: 'running', audioMs: 0 });
  const next = stats.begin(
    owner,
    { sources: ['system'], speechModel: 'server', speechServer: randomUUID() },
    'switch',
  )!;
  stats.resolved(
    next,
    { sources: ['system'], speechModel: 'server' },
    {
      url: 'https://private.invalid',
      token: 'restricted',
      name: 'private-label',
      protocol: 'funasr',
      model: 'untrusted-model',
    },
  );
  now += 800;
  const final = { id: randomUUID(), silenceStartMs: now - 610 };
  expect(stats.final(final)).toBe(610);
  stats.final(final);
  stats.final({ id: randomUUID() });
  stats.gap({
    type: 'gap',
    source: 'system',
    message: 'private details',
    segmentId: randomUUID(),
    failure: 'rate_limit',
  });
  const report = {
    measurementId: old,
    id: randomUUID(),
    session: 'owner',
    provider: 'aliyun' as const,
    region: 'singapore' as const,
    audioMs: 280,
  };
  stats.usage(report);
  stats.meter({ type: 'recognition-meter', id: old, phase: 'progress', audioMs: 980 });
  stats.meter({ type: 'recognition-meter', id: next, phase: 'running', audioMs: 0 });
  expect(stats.currentSource()).toEqual({ source: 'self_hosted', protocol: 'funasr' });
  stats.usage(report);
  stats.usage({ ...report, id: randomUUID(), audioMs: 19 });
  stats.error('service');
  stats.meter({ type: 'recognition-meter', id: next, phase: 'retry', audioMs: 31 });
  stats.meter({ type: 'recognition-meter', id: next, phase: 'running', audioMs: 31 });
  stats.finish(next, 'stop');
  stats.release();
  expect(events.map((e) => e.type)).toEqual([
    'speech_recognition',
    'speech_api_transfer',
    'speech_api_transfer',
    'speech_recognition',
  ]);
  expect(events[0]).toMatchObject({
    segmentId: old,
    outcome: 'success',
    endedBy: 'switch',
    startupMs: 100,
    firstFinalMs: 900,
    endToFinalBuckets: [0, 0, 1, 0, 0, 0, 0],
    endToFinalUnknown: 1,
    finalSegments: 2,
    audioMs: 980,
    failedSegments: 1,
    failures: { rate_limit: 1 },
  });
  expect(events[1]).toMatchObject({ segmentId: old, requests: 1, sentAudioMs: 280 });
  expect(events[2]).toMatchObject({ segmentId: old, requests: 1, sentAudioMs: 19 });
  expect(events[3]).toMatchObject({
    segmentId: next,
    automaticReconnects: 1,
    audioMs: 31,
    outcome: 'success',
  });
  expect(events.every(isSpeechRecognitionDetail)).toBe(true);
  expect(JSON.stringify(events)).not.toMatch(/private|restricted|untrusted/);
  expect(isSpeechRecognitionDetail({ ...events[0], endToFinalUnknown: 99 })).toBe(false);
  expect(isSpeechRecognitionSource({ source: 'self_hosted', model: 'custom' })).toBe(false);
  expect(
    speechRecognitionSource({
      speechModel: 'api',
      speechProvider: 'openai',
      speechApiModel: 'private-model',
    }),
  ).toEqual({ source: 'openai' });
});

it('captures unsuccessful and cancelled attempts without treating uncommitted selections as active', async () => {
  const stats = new SpeechMeasurements();
  const recorded: SpeechRecognitionDetail[] = [];
  const capture = () => ({
    interviewId: randomUUID(),
    record: (v: SpeechRecognitionDetail | SpeechMeasurementExtension) => { if (isSpeechRecognitionDetail(v)) recorded.push(v); },
  });
  const call = {
    op: 'switch-recognizer' as const,
    options: { sources: [], speechModel: 'qwen' as const, inferenceDevice: 'metal' as const },
  };
  await expect(
    stats.call(call, capture, undefined, async () => {
      throw Error('private detail');
    }),
  ).rejects.toThrow('private detail');
  await stats.call(call, capture, undefined, async () => ({
    state: 'running',
    model: 'unsafe',
    switchCancelled: true,
  }));
  expect(recorded).toHaveLength(2);
  expect(recorded[0]).toMatchObject({
    outcome: 'failure',
    endedBy: 'error',
    failureSource: 'service',
  });
  expect(recorded[1]).toMatchObject({ outcome: 'cancelled', endedBy: 'cancel' });
  expect(stats.currentSource()).toBeUndefined();
  expect(recorded.every(isSpeechRecognitionDetail)).toBe(true);
});

it('persists cumulative active measurements before a terminal event and reopens the same v3 IDs', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'voxcue-speech-checkpoint-'));
  let now = Date.UTC(2026, 9, 30, 23, 59, 58),
    mono = 100;
  const service = new Telemetry({
    root,
    platform: 'macos',
    version: '1.5.0',
    now: () => now,
    monotonic: () => mono,
  });
  const stats = new SpeechMeasurements(
    () => now,
    () => mono,
  );
  try {
    await service.settle();
    service.beginInterview();
    const owner = service.captureDetail('interview')!;
    const id = stats.begin(
      owner,
      {
        sources: ['system'],
        speechModel: 'api',
        speechProvider: 'openai',
        speechApiModel: 'gpt-live-transcribe',
      },
      'start',
    )!;
    stats.meter({ type: 'recognition-meter', id, phase: 'running', audioMs: 0 });
    const minute = Math.floor(now / 60000) * 60000;
    const socket = randomUUID();
    const previous = { id: socket, sequence: 1, minuteAt: minute, requests: 1, audioMs: 1800 };
    stats.transfer(id, previous);
    stats.transfer(id, previous);
    now += 16000;
    mono += 16000;
    stats.transfer(id, {
      id: socket,
      sequence: 2,
      minuteAt: minute + 60000,
      requests: 0,
      audioMs: 2200,
    });
    stats.final({ id: randomUUID(), silenceStartMs: now - 300 });
    stats.meter({ type: 'recognition-meter', id, phase: 'progress', audioMs: 8100 });
    const restore = async () => {
      const q = new TelemetryDetailQueue(path.join(root, telemetryDetailQueueFile));
      await q.load(now);
      return q.events;
    };
    await vi.waitFor(async () => {
      const queued = await restore();
      expect(queued.some(({ data }) => data.type === 'speech_recognition_checkpoint' && data.sequence === 2)).toBe(true);
    });
    const beforeTerminal = await restore();
    expect((await restore()).map((e) => e.id)).toEqual(beforeTerminal.map((e) => e.id));
    const data = beforeTerminal.map((e) => e.data);
    expect(data.map(e => e.type).sort()).toEqual(['speech_api_transfer_slice', 'speech_api_transfer_slice', 'speech_recognition_checkpoint']);
    expect(data.filter((e) => e.type === 'speech_recognition_checkpoint').at(-1)).toMatchObject({
      segmentId: id,
      phase: 'running',
      sequence: 2,
      audioMs: 8100,
      finalSegments: 1,
      elapsedMs: 16000,
    });
    expect(data.filter((e) => e.type === 'speech_api_transfer_slice')).toMatchObject([
      { segmentId: id, minuteAt: minute, requests: 1, sentAudioMs: 1800 },
      { segmentId: id, minuteAt: minute + 60000, requests: 0, sentAudioMs: 2200 },
    ]);
    expect(JSON.stringify(data)).not.toContain(socket);
  } finally {
    stats.release();
    try {
      await service.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

it('recovers a trusted clock after a jump and retains the actual terminal failure source', async () => {
  let wall = 100000,
    mono = 0;
  const stats = new SpeechMeasurements(
    () => wall,
    () => mono,
  );
  const events: SpeechRecognitionDetail[] = [];
  const owner = {
    interviewId: randomUUID(),
    record: (d: SpeechRecognitionDetail | SpeechMeasurementExtension) => { if (isSpeechRecognitionDetail(d)) events.push(d); },
  };
  const options: SpeechOptions = { sources: ['microphone'] };
  const id = stats.begin(owner, options, 'start')!;
  stats.meter({ type: 'recognition-meter', id, phase: 'running', audioMs: 0 });
  wall += 8000;
  mono += 3000;
  expect(stats.final({ id: randomUUID(), silenceStartMs: wall - 5000 })).toBeUndefined();
  mono += 2000;
  wall += 2000;
  expect(stats.final({ id: randomUUID(), silenceStartMs: wall - 200 })).toBe(200);
  stats.error('system');
  stats.meter({ type: 'recognition-meter', id, phase: 'running', audioMs: 100 });
  stats.finish(id, 'pause');
  expect(events[0]).toMatchObject({ outcome: 'success', endToFinalUnknown: 1 });
  expect(events[0]).not.toHaveProperty('failureSource');
  await expect(
    stats.call(
      { op: 'start', options },
      () => owner,
      undefined,
      async (started) => {
        stats.meter({
          type: 'recognition-meter',
          id: started!,
          phase: 'error',
          audioMs: 0,
          failureSource: 'microphone',
        });
        throw Error('synthetic startup failure');
      },
    ),
  ).rejects.toThrow('synthetic');
  expect(events[1]).toMatchObject({
    endedBy: 'error',
    outcome: 'failure',
    failureSource: 'microphone',
  });
  stats.release();
});

it('keeps a recently retired socket with its original segment after more than 32 switches', () => {
  const stats = new SpeechMeasurements();
  const oldEvents: (SpeechRecognitionDetail | SpeechMeasurementExtension)[] = [];
  const old = {
    interviewId: randomUUID(),
    record: (e: SpeechRecognitionDetail | SpeechMeasurementExtension) => oldEvents.push(e),
  };
  const next = { interviewId: randomUUID(), record() {} };
  const options: SpeechOptions = {
    sources: ['system'],
    speechModel: 'api',
    speechProvider: 'openai',
  };
  const id = stats.begin(old, options, 'start')!;
  stats.meter({ type: 'recognition-meter', id, phase: 'running', audioMs: 0 });
  stats.finish(id, 'switch');
  for (let index = 0; index < 40; index++) {
    const candidate = stats.begin(next, options, 'switch')!;
    stats.finish(candidate, 'cancel');
  }
  const speech = randomUUID(),
    minuteAt = Math.floor(Date.now() / 60000) * 60000;
  stats.transfer(id, { id: speech, sequence: 1, minuteAt, requests: 1, audioMs: 180 });
  stats.usage({ id: speech, measurementId: id, provider: 'openai', session: 'test', audioMs: 180 });
  expect(oldEvents.at(-2)).toMatchObject({
    type: 'speech_api_transfer_slice',
    interviewId: old.interviewId,
    segmentId: id,
    sentAudioMs: 180,
  });
  expect(oldEvents.at(-1)).toMatchObject({
    type: 'speech_api_transfer',
    interviewId: old.interviewId,
    segmentId: id,
    sentAudioMs: 180,
  });
  stats.release();
});
