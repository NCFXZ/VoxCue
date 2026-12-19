import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  DownloadTransfer,
  selectDownloadSource,
  TransferError,
} from '../../electron/backend/transfer';
import { transferPolicy as policy } from '../../electron/backend/transferPolicy';
import type { DownloadSource } from '../../electron/backend/downloads';

const asset = { tag: 'v1.2.3', name: 'VoxCue-1.2.3-arm64.zip', size: policy.minFileBytes };
const sample = new Uint8Array(policy.probeBytes);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  expect(timers).toBe(0);
});

// Headers, bytes and EOF can arrive separately, even after a request is cancelled.
function request(url: string, init: RequestInit) {
  const response = Promise.withResolvers<Response>();
  const range = new Headers(init.headers).get('range');
  const cancel = vi.fn();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
    cancel,
  });
  function reply(status = range ? 206 : 200, span = range?.slice(6)) {
    const headers = new Headers();
    if (span) headers.set('Content-Range', `bytes ${span}/${asset.size}`);
    response.resolve(new Response(body, { status, headers }));
  }
  function finish(bytes: Uint8Array) {
    stream.enqueue(bytes);
    stream.close();
  }
  return { url, init, range, response, cancel, stream, reply, finish };
}

function fixture() {
  const calls: ReturnType<typeof request>[] = [];
  const controller = new AbortController();
  const fetcher: typeof fetch = (url, init) => {
    const call = request(String(url), init!);
    calls.push(call);
    return call.response.promise;
  };
  const { signal } = controller;
  const select = (preferred: DownloadSource = 'github', size = asset.size) =>
    selectDownloadSource(preferred, { ...asset, size }, fetcher, signal);
  const transfer = (source: DownloadSource = 'github') =>
    new DownloadTransfer({ tag: asset.tag, binary: asset, source }, fetcher, signal);
  const written: number[] = [];
  function record(bytes: Uint8Array) {
    written.push(...bytes);
  }
  return { calls, controller, select, transfer, written, record };
}

it('skips small files and uses one pair of anonymous equal ranges for a large file', async () => {
  const { calls, select, transfer } = fixture();
  expect(await select('cnb', policy.minFileBytes - 1)).toBe('cnb');
  expect(calls).toHaveLength(0);
  const choice = select();
  await tick();
  const suffix = `/releases/download/${asset.tag}/${asset.name}`;
  const mirror = 'https://cnb.cool/voxcue-release/voxcue-release/-' + suffix;
  expect(calls.map((c) => c.url)).toEqual([
    'https://github.com/NCPub/VoxCue-release' + suffix,
    mirror,
  ]);
  for (const call of calls) {
    expect(call.range).toBe(`bytes=0-${sample.length - 1}`);
    call.reply();
  }
  // The sample is complete, but EOF has not arrived yet.
  calls[1].stream.enqueue(sample);
  await tick();
  expect(calls[0].cancel).toHaveBeenCalledOnce();
  const source = await choice;
  expect(source).toBe('cnb');

  // Very slow, but progressing. No more probes or opportunistic switches.
  const active = transfer(source);
  const lengths: number[] = [];
  const done = active.read(17, asset.size - 17, (bytes) => {
    lengths.push(bytes.length);
  });
  calls[2].reply();
  for (const byte of [1, 2]) {
    calls[2].stream.enqueue(Uint8Array.of(byte));
    await tick(45_000);
  }
  calls[2].finish(new Uint8Array(asset.size - 19));
  await done;
  expect(lengths).toEqual([1, 1, asset.size - 19]);
  expect(calls).toHaveLength(3);
  expect(calls[2].url).toBe(mirror);
  for (const call of calls) {
    expect(call.init).toMatchObject({ credentials: 'omit', cache: 'no-store' });
    expect(Object.fromEntries(new Headers(call.init.headers))).toEqual({
      'accept-encoding': 'identity',
      range: call.range,
    });
  }
});

it.each([
  [0, 0, 'cnb'],
  [sample.length / 2, sample.length / 2 + 1, 'cnb'],
  [sample.length / 4, sample.length / 2, 'github'],
] as const)('compares %i and %i bytes on the same deadline', async (local, other, expected) => {
  const { calls, select } = fixture();
  const choice = select('cnb');
  await tick();
  for (const [i, bytes] of [local, other].entries()) {
    calls[i].reply();
    if (bytes) calls[i].stream.enqueue(sample.subarray(0, bytes));
  }
  await tick(policy.probeTimeoutMs - 1);
  for (const call of calls) expect(call.cancel).not.toHaveBeenCalled();
  await tick(1);
  expect(await choice).toBe(expected);
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call.cancel).toHaveBeenCalledOnce();
});

it.each(['truncated', 'oversized', 'bad-range', 'failed'])('discards a %s probe', async (mode) => {
  const { select, calls } = fixture();
  const choice = select();
  await tick();
  const [primary, mirror] = calls;
  if (mode === 'failed') primary.response.reject(Error('offline'));
  else if (mode === 'bad-range') primary.reply(206, '1-' + sample.length);
  else {
    primary.reply();
    primary.finish(mode === 'oversized' ? new Uint8Array(sample.length + 1) : sample.subarray(1));
  }
  mirror.reply();
  mirror.stream.enqueue(sample.subarray(0, sample.length / 4));
  await tick(policy.probeTimeoutMs);
  expect(await choice).toBe('cnb');
  if (mode === 'bad-range') expect(primary.cancel).toHaveBeenCalledOnce();
});

it('cancels an open and a late probe without starting the download', async () => {
  const { calls, controller, select } = fixture();
  const done = select();
  await tick();
  calls[0].reply();
  calls[0].stream.enqueue(sample.subarray(1));
  await tick();
  controller.abort();
  await expect(done).rejects.toBe(controller.signal.reason);
  calls[1].reply();
  await tick();
  expect(calls).toHaveLength(2);
  for (const call of calls) expect(call.cancel).toHaveBeenCalledOnce();
});

it('resumes a failed gap after its pending disk write and preserves the source for the next gap', async () => {
  const { transfer, calls, record, written } = fixture();
  const active = transfer();
  const disk = Promise.withResolvers<void>();
  const open = vi.fn(async () => {});
  const progress: number[] = [];
  const consume = async (bytes: Uint8Array) => {
    await disk.promise;
    record(bytes);
    progress.push(written.length);
  };
  const done = active.read(17, 4, consume, { beforeRead: open });
  calls[0].reply();
  calls[0].stream.enqueue(Uint8Array.of(1, 2));
  await tick();
  calls[0].stream.error(Error('disconnected'));
  await tick();
  expect(calls).toHaveLength(1);
  expect(progress).toEqual([]);
  disk.resolve();
  await tick();
  calls[1].reply();
  calls[1].finish(Uint8Array.of(3, 4));
  await done;
  const next = active.read(30, 1, consume);
  calls[2].reply();
  calls[2].finish(Uint8Array.of(5));
  await next;
  expect(open).toHaveBeenCalledOnce();
  expect(written).toEqual([1, 2, 3, 4, 5]);
  expect(progress).toEqual([2, 4, 5]);
  expect(calls.map((c) => c.range)).toEqual(['bytes=17-20', 'bytes=19-20', 'bytes=30-30']);
  expect(calls[0].url).not.toBe(calls[1].url);
  expect(calls[2].url).toBe(calls[1].url);
});

it.each([200, 206, 416])('refuses a misaligned resume with status %i', async (status) => {
  const { transfer, calls, record, written } = fixture();
  const done = transfer().read(17, 4, record);
  calls[0].reply();
  calls[0].finish(Uint8Array.of(1, 2));
  await tick();
  expect(calls[1].range).toBe('bytes=19-20');
  calls[1].reply(status, '18-19');
  await expect(done).rejects.toBeInstanceOf(TransferError);
  await expect(done).rejects.toMatchObject({ restartFull: true });
  expect(calls[1].cancel).toHaveBeenCalledOnce();
  expect(written).toEqual([1, 2]);
  expect(calls).toHaveLength(2);
});

it('cancels retry backoff after both sources fail, retaining exactly the written prefix', async () => {
  const { transfer, calls, controller, record, written } = fixture();
  const done = transfer().read(0, asset.size, record);
  calls[0].reply();
  calls[0].finish(Uint8Array.of(1, 2));
  await tick();
  calls[1].reply(503);
  await tick();
  expect(vi.getTimerCount()).toBe(1);
  controller.abort();
  await expect(done).rejects.toBe(controller.signal.reason);
  expect(calls).toHaveLength(2);
  expect(written).toEqual([1, 2]);
});

it('does not switch mirrors on disk failure', async () => {
  const { transfer, calls } = fixture();
  const failure = Error('disk full');
  const write = vi.fn().mockRejectedValue(failure);
  const done = transfer().read(0, asset.size, write);
  calls[0].reply();
  calls[0].stream.enqueue(Uint8Array.of(1));
  await expect(done).rejects.toBe(failure);
  expect(calls[0].cancel).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(1);
});
