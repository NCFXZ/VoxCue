import { expect, it, vi } from 'vitest';
import type { MessagePort } from 'node:worker_threads';
import { openRemoteStream } from '../../electron/backend/speech/remote';
import { workerSpeechSocket } from '../../electron/backend/speech/networkPort';

const postMessage = vi.hoisted(() => vi.fn());
vi.mock('node:worker_threads', async importOriginal => ({
  ...await importOriginal<typeof import('node:worker_threads')>(), parentPort: { postMessage },
}));

it('bounds stalled relay queues and reports failure without counting unsent audio', async () => {
  postMessage.mockImplementationOnce(({ speechPort }: { speechPort: MessagePort }) => {
    speechPort.postMessage({ opened: true });
    speechPort.postMessage({ frame: Buffer.from('{"header":{"event":"task-started"}}') });
  });
  const report = vi.fn();
  const socket = workerSpeechSocket('synthetic');
  const opened = new Promise<void>(ready => socket.once('open', ready));
  const stream = openRemoteStream({
    name: 'fixture', protocol: 'dashscope', model: 'fixture', token: '', url: '', connect: () => socket,
  }, () => {}, new AbortController().signal, report);
  await opened;
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 400; i++) stream.push(new Float32Array(1600));
  await expect(stream.finish()).rejects.toThrow();
  expect(report).toHaveBeenCalledExactlyOnceWith({ id: expect.any(String), audioMs: 0 });
});

it.each([false, true])('settles in-flight acknowledgements on cancellation (accepted=%s)', async accepted => {
  const report = vi.fn();
  const abort = new AbortController();
  postMessage.mockImplementationOnce(({ speechPort }: { speechPort: MessagePort }) => {
    speechPort.on('message', ({ key, frame, sequence }) => {
      if (key) {
        speechPort.postMessage({ opened: true });
        speechPort.postMessage({ frame: Buffer.from('{"header":{"event":"task-started"}}') });
      } else if (frame instanceof Uint8Array) {
        if (accepted) speechPort.postMessage({ accepted: sequence });
        abort.abort();
        speechPort.close();
      }
    });
  });
  const stream = openRemoteStream({
    name: 'fixture', protocol: 'dashscope', model: 'fixture', token: '', url: '',
    connect: () => workerSpeechSocket('synthetic'),
  }, () => {}, abort.signal, report);
  stream.push(new Float32Array(1600));
  await expect(stream.finish()).rejects.toThrow('取消');
  expect(report).toHaveBeenCalledExactlyOnceWith({ id: expect.any(String), audioMs: accepted ? 100 : 0 });
});
it.each([false, true])('counts exactly the frames accepted by the main socket (accepted=%s)', async accepted => {
  const report = vi.fn();
  postMessage.mockImplementationOnce(({ speechPort }: { speechPort: MessagePort }) => {
    speechPort.on('message', ({ key, frame, sequence }) => {
      if (key) {
        speechPort.postMessage({ opened: true });
        speechPort.postMessage({ frame: Buffer.from('{"header":{"event":"task-started"}}') });
      } else if (typeof frame !== 'string') {
        if (accepted) {
          speechPort.postMessage({ accepted: sequence });
          speechPort.postMessage({ accepted: sequence });
        }
        speechPort.postMessage({ failed: true });
        speechPort.close();
      }
    });
  });
  const stream = openRemoteStream({
    name: 'fixture', protocol: 'dashscope', model: 'fixture', token: '', url: '',
    connect: () => workerSpeechSocket('synthetic'),
  }, () => {}, new AbortController().signal, report);
  stream.push(new Float32Array(3200));
  await expect(stream.finish()).rejects.toThrow();
  expect(report).toHaveBeenCalledExactlyOnceWith({ id: expect.any(String), audioMs: accepted ? 100 : 0 });
});
