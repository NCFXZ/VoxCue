import { afterEach, expect, it, vi } from 'vitest';
import type { SpeechEvent } from '../../electron/contracts/speech';
const runtime = vi.hoisted(() => ({ idle: true, progress: undefined as number | undefined,
  workers: [] as { emit(name: string, message: unknown): boolean }[] }));
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Worker: class extends EventEmitter {
      constructor() { super(); runtime.workers.push(this); }
      postMessage(message: any) {
        queueMicrotask(() => this.emit('message', { id: message.id,
          value: message.op === 'init' || message.op === 'close' ? {} : {
            progress: { system: runtime.progress }, idle: { system: runtime.idle, microphone: true },
          },
        }));
      }
      async terminate() { this.emit('exit'); return 0; }
    },
  };
});
import { Recognizer } from '../../electron/backend/speech/recognizer';
const recognizers: Recognizer[] = [];
afterEach(async () => {
  await Promise.all(recognizers.splice(0).map(recognizer => recognizer.close()));
  runtime.workers.length = 0;
});

it('forwards usage during recognizer retirement while filtering late partial and final text', async () => {
  const events: SpeechEvent[] = [];
  const recognizer = await Recognizer.load({}, event => events.push(event), new AbortController().signal);
  recognizers.push(recognizer);
  const worker = runtime.workers[0];
  const closing = recognizer.close();
  const usage: SpeechEvent = { type: 'usage', usage: {
    session: 'retiring-session', provider: 'aliyun', region: 'singapore', id: 'retiring-request', audioMs: 200,
  } };
  worker.emit('message', { event: usage });
  for (const final of [false, true]) worker.emit('message', { event: { type: 'segment', segment: {
    id: 'old-segment', source: 'system', text: '旧识别器文字', final, startMs: 0, endMs: 200,
  } } });
  await closing;
  expect(events).toEqual([usage]);
});

it('an explicit busy state blocks handoff after discontinuity clears its audio clock', async () => {
  const recognizer = await Recognizer.load({}, () => {}, new AbortController().signal);
  recognizers.push(recognizer);
  expect(recognizer.canSwitch('system')).toBe(true);
  runtime.idle = false;
  runtime.progress = 2000;
  await recognizer.feed('system', new Float32Array(512), 16000, 0);
  expect(recognizer.canSwitch('system')).toBe(false);
  runtime.progress = undefined;
  await recognizer.discontinuity('system');
  expect(recognizer.processedThrough('system')).toBeUndefined();
  expect(recognizer.canSwitch('system')).toBe(false);
  expect(recognizer.canSwitch('microphone')).toBe(true);
  runtime.idle = true;
  await recognizer.feed('system', new Float32Array(512), 16000, 0);
  expect(recognizer.canSwitch('system')).toBe(true);
});
