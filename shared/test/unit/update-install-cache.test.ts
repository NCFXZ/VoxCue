import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as publication from '../../electron/backend/atomicFile';
import {
  UpdateCache, platformUpdateInfo, sameUpdatePackage, updateInterval, type PlatformUpdateInfo,
} from '../../electron/backend/updates/cache';

function offer(version: string, digest = 1) {
  const name = `VoxCue-${version}-arm64.zip`;
  return platformUpdateInfo({
    version, tag: 'v' + version, publishedAt: 1_700_000_000_000, manifest: 'latest-mac.yml',
    binary: { name, size: 12 },
  }, { version, files: [{ url: name, size: 12, sha512: Buffer.alloc(64, digest).toString('base64') }] });
}

const downloaded = offer('2.0.2');
const signal = new AbortController().signal;
let directory: string;
let cache: UpdateCache;
let now: number;
const restart = () => new UpdateCache(directory, 'macos-arm64');
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'voxcue-install-cache-'));
  now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  cache = restart();
  await cache.latest(false, async () => downloaded);
  await cache.completeDownload(downloaded);
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (path.dirname(directory) === path.resolve(tmpdir()) && path.basename(directory).startsWith('voxcue-install-cache-'))
    await rm(directory, { recursive: true, force: true });
});

it('checks within the hourly window, accepts another mirror and preserves the download cooldown', async () => {
  await cache.deferAutomaticDownload();
  const checked = now += 1_000;
  const lookup = vi.fn(async () => ({
    ...downloaded, selectedRelease: { ...downloaded.selectedRelease, source: 'cnb' as const, publishedAt: now },
  }));
  await expect(cache.recheckInstall(downloaded, signal, lookup)).resolves.toBeUndefined();
  expect(lookup).toHaveBeenCalledOnce();
  expect(restart().lastCheckedAt()).toBe(checked);
  expect(restart().automaticAllowed()).toBe(false);
  now += updateInterval;
  await expect(restart().recheckInstall(downloaded, signal, async () => undefined)).resolves.toBeUndefined();
  expect(restart().lastCheckedAt()).toBe(checked);
  expect(restart().completed()).toEqual(downloaded);
});

it('bypasses failed checks immediately while preserving the existing automatic download cooldown', async () => {
  await cache.deferAutomaticDownload();
  const failure = async () => { throw Error('bad signature'); };
  await expect(cache.recheckInstall(downloaded, signal, failure)).rejects.toThrow('bad signature');
  await expect(cache.latest(true, failure)).rejects.toThrow('bad signature');
  expect(restart().automaticAllowed()).toBe(false);
  const replacement = offer('2.0.3');
  expect(await restart().latest(true, async () => replacement)).toEqual(replacement);
  expect(restart().automaticAllowed()).toBe(false);
  now += updateInterval;
  expect(restart().automaticAllowed()).toBe(true);
});

it.each([offer('2.0.0'), offer('2.0.1'), offer('2.0.3'), offer('2.0.2', 2)])(
  'rejects stale approval after a trusted change to $version, including after restart and expiry', async fresh => {
    await expect(cache.recheckInstall(downloaded, signal, async () => fresh)).resolves.toBe(fresh.version);
    expect(await restart().latest(false, async () => { throw Error('Unexpected lookup'); })).toEqual(fresh);
    now += updateInterval;
    const restored = restart();
    expect(sameUpdatePackage(restored.info()!, downloaded)).toBe(false);
    await expect(restored.recheckInstall(downloaded, signal, async () => undefined)).resolves.toBe(fresh.version);
    expect(restart().info()).toEqual(fresh);
  },
);

it('preempts a stalled background fetch and ignores its late value, blocking simultaneous installation', async () => {
  now += updateInterval;
  const started = Promise.withResolvers<AbortSignal>();
  const response = Promise.withResolvers<PlatformUpdateInfo>();
  const background = cache.refreshDownloaded(downloaded, signal, active => {
    started.resolve(active);
    return response.promise;
  });
  const active = await started.promise;
  const rejected = expect(background).rejects.toMatchObject({ name: 'AbortError' });
  const fresh = offer('2.0.1');
  const check = cache.recheckInstall(downloaded, signal, async () => fresh);
  await expect(cache.recheckInstall(downloaded, signal, async () => downloaded)).rejects.toThrow('in progress');
  await rejected;
  expect(active.aborted).toBe(true);
  expect(await check).toBe(fresh.version);
  response.resolve(downloaded);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(restart().info()).toEqual(fresh);
});

it.each([true, false])('waits for a background withdrawal to be saved (write succeeds: %s)', async saved => {
  now += updateInterval;
  const writing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = publication.atomicFile;
  const withdrawal = offer('2.0.0');
  vi.spyOn(publication, 'atomicFile').mockImplementationOnce(original).mockImplementationOnce(async (...args) => {
    writing.resolve();
    await resume.promise;
    if (!saved) throw Error('withdrawal write failed');
    return original(...args);
  });
  const background = cache.refreshDownloaded(downloaded, signal, async () => withdrawal);
  await writing.promise;
  const rejected = expect(background).rejects.toMatchObject(saved
    ? { name: 'AbortError' } : { message: 'withdrawal write failed' });
  const check = cache.recheckInstall(downloaded, signal, async () => undefined);
  resume.resolve();
  await rejected;
  if (saved) {
    expect(await check).toBe(withdrawal.version);
    expect(restart().info()).toEqual(withdrawal);
  } else {
    await expect(check).rejects.toThrow('offline');
    expect(restart().completed()).toBeUndefined();
    await expect(restart().recheckInstall(downloaded, signal, async () => undefined)).rejects.toThrow('offline');
  }
});

it('preserves the existing offline offer and backoff after an unsuccessful background lookup', async () => {
  now += updateInterval;
  await expect(cache.refreshDownloaded(downloaded, signal, async () => { throw Error('offline'); }))
    .rejects.toThrow('offline');
  const restored = restart();
  expect(restored.completed()).toEqual(downloaded);
  await expect(restored.latest(false, async () => downloaded)).rejects.toThrow('hourly');
  await expect(restored.recheckInstall(downloaded, signal, async () => undefined)).resolves.toBeUndefined();
});

it('keeps cancelled checks from publishing late changes', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<PlatformUpdateInfo>();
  const check = cache.recheckInstall(downloaded, controller.signal, () => {
    started.resolve();
    return pending.promise;
  });
  await started.promise;
  controller.abort();
  await expect(check).rejects.toMatchObject({ name: 'AbortError' });
  pending.resolve(offer('2.0.0'));
  await expect(cache.recheckInstall(downloaded, signal, async () => undefined)).resolves.toBeUndefined();
  expect(restart().info()).toEqual(downloaded);
});

it.each(['signature', 'digest', 'persistence'])('fails closed on %s failure until a trusted response arrives', async failure => {
  if (failure === 'persistence') {
    const original = publication.atomicFile;
    vi.spyOn(publication, 'atomicFile').mockImplementationOnce(original)
      .mockRejectedValueOnce(Error('result write failed'));
  }
  await expect(cache.recheckInstall(downloaded, signal, async () => {
    if (failure === 'signature') throw Error('signature rejected');
    if (failure === 'digest') return { ...downloaded, files: [{ ...downloaded.files[0], sha512: 'invalid' }] };
    return offer('2.0.0');
  })).rejects.toThrow(/signature rejected|checksum|result write failed/);
  const recovered = restart();
  expect(recovered.completed()).toBeUndefined();
  expect(recovered.info()).toBeUndefined();
  await expect(recovered.recheckInstall(downloaded, signal, async () => undefined)).rejects.toThrow('offline');
  const next = offer('2.0.3');
  expect(await recovered.latest(false, async () => next)).toEqual(next);
  expect(restart().info()).toEqual(next);
});
