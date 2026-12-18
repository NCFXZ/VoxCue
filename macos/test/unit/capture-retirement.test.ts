import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const native = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: native.spawn, execFile: vi.fn() }));
import { CoreAudioCapture } from '../../electron/speech/capture';
import { SpeechController } from '../../electron/speech/controller';
beforeEach(() => {
  vi.useFakeTimers();
  native.spawn.mockReset();
});
afterEach(() => vi.useRealTimers());
function fixture(kill = () => true) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
    kill: vi.fn(kill),
  });
  native.spawn.mockReturnValue(child);
  const audio = vi.fn();
  const failure = vi.fn();
  const audioLost = vi.fn();
  const capture = new CoreAudioCapture('synthetic', 'system', undefined, audio, failure, audioLost);
  const ready = async (value = capture) => {
    const start = value.start();
    child.stderr.emit('data', Buffer.from('{"type":"started"}\n'));
    await start;
  };
  return { child, capture, audio, failure, audioLost, ready };
}
function pcmPacket() {
  const packet = Buffer.alloc(25);
  packet.writeUInt32LE(21);
  packet[4] = 1;
  packet.writeUInt32LE(16000, 5);
  packet.writeFloatLE(0.25, 21);
  return packet;
}
it('shares stop work, drains audio after exit and requires actual close', async () => {
  const f = fixture();
  await f.ready();
  let settled = false;
  const stopping = f.capture.stop();
  expect(f.capture.stop()).toBe(stopping);
  void stopping.then(() => {
    settled = true;
  });
  f.child.emit('exit', 0);
  await Promise.resolve();
  expect(settled).toBe(false);
  f.child.stdout.emit('data', pcmPacket());
  expect(f.audio.mock.calls[0][0].samples[0]).toBe(0.25);
  f.child.emit('close', 0);
  await stopping;
  expect(f.capture.retired).toBe(true);
  expect(f.child.kill).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['stop', 'unexpected exit'])('reports truncated PCM without a gap at %s', async reason => {
  const f = fixture();
  const controller = new SpeechController('synthetic-model', 'synthetic', vi.fn());
  const capture = (controller as any).adapter.create(
    'synthetic', 'system', undefined, f.audio, f.failure, f.audioLost,
  );
  await f.ready(capture);
  const stopping = reason === 'stop' ? capture.stop() : undefined;
  const packet = pcmPacket();
  f.child.stdout.emit('data', Buffer.concat([packet, packet.subarray(0, packet.length - 1)]));
  f.child.emit('exit', stopping ? 0 : 1);
  expect(f.audioLost).not.toHaveBeenCalled();
  f.child.emit('close', stopping ? 0 : 1);
  expect(f.audio).toHaveBeenCalledOnce();
  expect(f.audioLost).toHaveBeenCalledOnce();
  if (stopping) {
    await expect(stopping).rejects.toBe(capture.terminalError);
    expect(f.failure).not.toHaveBeenCalled();
  } else {
    expect(f.failure).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('无效'), false);
    await capture.stop();
  }
});
it.each(['success', 'false', 'throw'] as const)(
  'never equates kill %s with close; fences replacement until late close',
  async (mode) => {
    const f = fixture(() => {
      if (mode === 'throw') throw Error('synthetic kill failure');
      return mode !== 'false';
    });
    const controller = new SpeechController('synthetic-model', 'synthetic', vi.fn());
    const adapter = (controller as any).adapter;
    const capture = adapter.create('synthetic', 'system', undefined, vi.fn(), vi.fn());
    await f.ready(capture);
    const stopped = capture.stop().then(
      () => undefined,
      (error: Error) => error,
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(await stopped).toBeInstanceOf(Error);
    expect(capture.retiring).toBe(true);
    expect(f.child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(() => adapter.create('synthetic', 'microphone', undefined, vi.fn(), vi.fn())).toThrow(
      '尚未退出',
    );
    await expect(capture.start()).rejects.toThrow('尚未退出');
    expect(native.spawn).toHaveBeenCalledOnce();
    f.child.emit('close', null);
    await capture.stop();
    expect(capture.retiring).toBe(false);
    expect(() =>
      adapter.create('synthetic', 'microphone', undefined, vi.fn(), vi.fn()),
    ).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  },
);
it('reports forced shutdown even when close is subsequently confirmed', async () => {
  const f = fixture();
  await f.ready();
  const result = f.capture.stop().catch((error: Error) => error);
  await vi.advanceTimersByTimeAsync(2500);
  f.child.emit('close', null);
  expect((await result)!.message).toContain('强制停止');
  expect(f.capture.retiring).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('classifies an unexplained running exit as recoverable only after stdout/stderr close', async () => {
  const f = fixture();
  await f.ready();
  f.child.emit('exit', 1);
  expect(f.failure).not.toHaveBeenCalled();
  f.child.emit('close', 1);
  expect(f.failure).toHaveBeenCalledWith(expect.stringContaining('进程已退出'), true);
  await f.capture.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  'permission-denied',
  'device-unavailable',
  'device-changed-or-backpressure',
  'unsupported-audio-format-or-layout',
])('never treats structured %s after exit as recoverable', async (code) => {
  const f = fixture();
  await f.ready();
  f.child.emit('exit', 1);
  f.child.stderr.emit('data', Buffer.from(JSON.stringify({ type: 'error', code }) + '\n'));
  f.child.emit('close', 1);
  await f.capture.stop();
  expect(f.failure).toHaveBeenCalledOnce();
  expect(f.failure.mock.calls[0][1]).toBe(false);
  expect(f.audioLost).toHaveBeenCalledTimes(code === 'device-changed-or-backpressure' ? 1 : 0);
});

it('does not retry an ambiguous EPIPE that precedes permission output', async () => {
  const f = fixture();
  await f.ready();
  f.child.stdin.emit('error', Error('synthetic EPIPE'));
  f.child.stderr.emit('data', Buffer.from('{"type":"error","code":"permission-denied"}\n'));
  f.child.emit('close', 1);
  await f.capture.stop();
  expect(f.failure).toHaveBeenCalledOnce();
  expect(f.failure.mock.calls[0][1]).toBe(false);
});

it('does not recover an exit before initial ready', async () => {
  const f = fixture();
  const starting = f.capture.start();
  f.child.emit('exit', 1);
  f.child.emit('close', 1);
  await expect(starting).rejects.toThrow('启动失败');
  expect(f.failure).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps startup bounded when exit occurs before ready but its pipes never close', async () => {
  const f = fixture();
  const starting = f.capture.start().catch((error: Error) => error);
  f.child.emit('exit', 1);
  await vi.advanceTimersByTimeAsync(100000);
  expect(await starting).toBeInstanceOf(Error);
  expect(f.capture.retiring).toBe(true);
  expect(f.failure).not.toHaveBeenCalled();
  f.child.emit('close', 1);
  await f.capture.stop();
  expect(f.capture.retiring).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports a running exit with unclosed pipes without permitting an automatic replacement', async () => {
  const f = fixture();
  await f.ready();
  f.child.emit('exit', 1);
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.failure).toHaveBeenCalledWith(expect.stringContaining('尚未确认退出'), false);
  expect(f.capture.retiring).toBe(true);
  f.child.emit('close', 1);
  await f.capture.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it('drains a fragmented final packet after a route change before permitting recovery', async () => {
  const f = fixture();
  await f.ready();
  const packet = pcmPacket();
  f.child.stdout.emit('data', packet.subarray(0, 10));
  f.child.stderr.emit('data', Buffer.from('{"type":"error","code":"device-changed"}\n'));
  expect(f.failure).toHaveBeenCalledWith(expect.any(String), true);
  const recovery = f.capture.stop('recover');
  f.child.stdout.emit('data', packet.subarray(10));
  f.child.emit('close', 1);
  await recovery;
  expect(f.audio.mock.calls[0][0].samples[0]).toBe(0.25);
  expect(f.audioLost).not.toHaveBeenCalled();
  expect(f.capture.retired).toBe(true);
});

it.each(['truncated-pcm', 'late-diagnostic'])('blocks automatic restart after %s during drain', async kind => {
  const f = fixture();
  await f.ready();
  const recovery = f.capture.stop('recover');
  if (kind === 'truncated-pcm') f.child.stdout.emit('data', Buffer.of(21, 0));
  else f.child.stderr.emit('data', Buffer.from('{"type":"error","code":"drain-failed"}'));
  f.child.emit('close', 1);
  await expect(recovery).rejects.toBe(f.capture.terminalError);
  expect(f.capture.terminalError).toBeInstanceOf(Error);
  expect(f.audioLost).toHaveBeenCalledOnce();
  expect(f.capture.retired).toBe(true);
});
