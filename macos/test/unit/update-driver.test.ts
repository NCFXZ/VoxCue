import { it, expect, vi, afterEach, afterAll } from 'vitest';
import { generateKeyPairSync, sign, createHash, randomUUID } from 'node:crypto';
import { writeFile, readFile, readdir, access, mkdir, symlink, lstat, link, unlink, open, rename, chmod } from 'node:fs/promises';
import path from 'node:path';
import { MacUpdateDriver } from '../../electron/updates/driver';
import * as archiveDownload from '../../electron/updates/download';
import { MacArchiveOwnership } from '../../electron/updates/archives';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { macDeltaPayload, macUpdatePayload } from '../../electron/updates/manifest';
import { cnbReleaseIndex, downloadUrl, regionLookup, releaseRepository, type DownloadSource } from '../../../shared/electron/backend/downloads';
import { UpdateCache, updateInterval } from '../../../shared/electron/backend/updates/cache';
import { macDeltaName } from '../../../shared/electron/backend/updates/releases';
import { UpdateService } from '../../../shared/electron/backend/updates/service';
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), quit: vi.fn(), version: '0.2.1' }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, unlink: vi.fn(fs.unlink), rename: vi.fn(fs.rename) };
});
vi.mock('electron', () => ({
  app: { getVersion: () => mocks.version, quit: mocks.quit },
  net: { fetch: mocks.fetch },
}));
const drivers: MacUpdateDriver[] = [];
const githubIndex = `https://api.github.com/repos/${releaseRepository}/releases`;
const system = (process as any).getSystemVersion;
(process as any).getSystemVersion = () => '26.0';
afterEach(async () => {
  await Promise.allSettled(drivers.splice(0).map((driver) => driver.dispose()));
  vi.restoreAllMocks();
  mocks.fetch.mockReset();
  mocks.quit.mockReset();
  mocks.version = '0.2.1';
});
afterAll(() => {
  (process as any).getSystemVersion = system;
});
function setup(bytes = Buffer.from('archive fixture'), version = '0.2.2', pair = generateKeyPairSync('ed25519')) {
  const publicKey = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x!, 'base64url').toString(
    'base64',
  );
  const update = {
    version,
    url: `VoxCue-${version}-arm64.zip`,
    size: bytes.length,
    sha512: createHash('sha512').update(bytes).digest('base64'),
    edSignature: sign(null, bytes, pair.privateKey).toString('base64'),
    minimumSystemVersion: '14.2',
  };
  const metadata = {
    version: update.version,
    minimumSystemVersion: update.minimumSystemVersion,
    files: [
      {
        ...update,
        voxcueSignature: sign(null, macUpdatePayload(update), pair.privateKey).toString('base64'),
      },
    ],
  };
  const cache = path.join(testRoot, 'mac-update-' + randomUUID());
  const archive = path.join(cache, 'archives', update.url);
  const stateFile = path.join(cache, 'release-cache.json');
  const asset = (source: DownloadSource, name = update.url) => downloadUrl(source, 'v' + version, name).href;
  const releases = [{
    draft: false,
    prerelease: false,
    published_at: new Date(1_700_000_000_000).toISOString(),
    tag_name: 'v' + version,
    assets: [
      { name: 'latest-mac.yml', size: 1000, state: 'uploaded' },
      { name: update.url, size: bytes.length, state: 'uploaded' },
    ],
  }];
  const fetcher = async (url: string) => {
    if (url === regionLookup) return new Response('loc=GB\n');
    if (url.startsWith(githubIndex + '?')) return Response.json(releases);
    if (url === cnbReleaseIndex) return Response.json({ schemaVersion: 1, releases });
    if ([asset('github', 'latest-mac.yml'), asset('cnb', 'latest-mac.yml')].includes(url))
      return Response.json(metadata);
    expect([asset('github'), asset('cnb')]).toContain(url);
    return new Response(bytes);
  };
  mocks.fetch.mockImplementation(fetcher);
  const create = (key = publicKey, directory = cache) => {
    let callback: (event: { type: string }) => void;
    const native = {
      begin: vi.fn((_url: string, cb: typeof callback) => {
        callback = cb;
      }),
      commit: vi.fn(),
      cancel: vi.fn(),
    };
    const driver = new MacUpdateDriver(key, native, directory);
    drivers.push(driver);
    driver.on('error', () => {});
    return { driver, native, event: (type: string) => callback({ type }) };
  };
  return {
    ...create(),
    create,
    cache,
    archive,
    stateFile,
    update,
    metadata,
    bytes,
    asset,
    fetcher,
    publicKey,
    pair,
  };
}
it('preserves an authenticated complete archive on ordinary and repeated quit without starting native installation', async () => {
  const f = setup();
  const ready = vi.fn();
  f.driver.on('update-downloaded', ready);
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  expect(ready).toHaveBeenCalledOnce();
  expect(f.native.begin).not.toHaveBeenCalled();
  const disposing = f.driver.dispose();
  expect(f.driver.dispose()).toBe(disposing);
  await disposing;
  expect(f.native.cancel).toHaveBeenCalledOnce();
  expect(f.native.commit).not.toHaveBeenCalled();
  expect(await readFile(f.archive)).toEqual(f.bytes);
  expect((await lstat(f.archive)).mode & 0o077).toBe(0);
});
it('explicit install revalidates, commits only on native ready, and preserves committed installation during quit', async () => {
  const f = setup();
  const method = vi.fn(), handoff = vi.fn();
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate(undefined, method);
  expect(method).toHaveBeenCalledExactlyOnceWith('full');
  await f.driver.downloadUpdate(undefined, method);
  expect(method).toHaveBeenLastCalledWith('cached');
  f.driver.quitAndInstall(false, true, handoff);
  await vi.waitFor(() => expect(f.native.begin).toHaveBeenCalledOnce());
  expect(f.native.commit).not.toHaveBeenCalled();
  expect(handoff).not.toHaveBeenCalled();
  f.event('ready');
  f.event('ready');
  expect(handoff).toHaveBeenCalledOnce();
  expect(f.native.commit).toHaveBeenCalledOnce();
  f.event('quit');
  f.event('quit');
  expect(mocks.quit).toHaveBeenCalledOnce();
  await f.driver.dispose();
  expect(f.native.cancel).not.toHaveBeenCalled();
  expect(await readFile(f.archive)).toEqual(f.bytes);
});
it('tampered downloaded cache cannot reach the installer and retains the current app', async () => {
  const f = setup();
  const error = vi.fn();
  f.driver.on('error', error);
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  await writeFile(f.archive, Buffer.alloc(f.bytes.length));
  await expect(f.driver.quitAndInstall()).rejects.toThrow('checksum');
  await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
  expect(f.native.begin).not.toHaveBeenCalled();
  expect(mocks.quit).not.toHaveBeenCalled();
});
it.each(['missing', 'corrupt', 'replaced', 'linked'])('offers a fresh download in the same session when the ZIP is %s before install', async (mode) => {
  const f = setup(undefined, '1.5.2');
  mocks.version = '1.5.1';
  const record = vi.fn();
  const service = new UpdateService({
    currentVersion: mocks.version, autoDownload: false, driver: f.driver, captureOperations: () => ({ record }),
    isInterviewActive: () => false, prepareInstall: async () => true, emit: () => {},
  });
  try {
    await service.start();
    expect((await service.download()).phase).toBe('downloaded');
    if (mode === 'missing') await unlink(f.archive);
    else if (mode === 'linked') {
      await rename(f.archive, f.archive + '.protected');
      await symlink(f.archive + '.protected', f.archive);
    } else {
      if (mode === 'replaced') await rename(f.archive, f.archive + '.original');
      await writeFile(f.archive, Buffer.alloc(f.bytes.length));
    }
    expect(await service.install()).toMatchObject({ phase: 'available', progress: null, availableVersion: f.update.version });
    expect(f.native.begin).not.toHaveBeenCalled();
    expect((await service.download()).phase).toBe('downloaded');
    expect(await readFile(f.archive)).toEqual(mode === 'replaced' ? Buffer.alloc(f.bytes.length) : f.bytes);
    if (mode === 'linked') expect((await lstat(f.archive)).isSymbolicLink()).toBe(true);
    expect(mocks.fetch.mock.calls.filter(([url]) => String(url).endsWith('.zip'))).toHaveLength(2);
    expect((await service.install()).phase).toBe('installing');
    const feed = f.native.begin.mock.calls[0][0];
    expect(Buffer.from(await (await fetch(new URL('update.zip', feed))).arrayBuffer())).toEqual(f.bytes);
    expect(record.mock.calls.flat().filter(e => e.result === 'handed_off')).toHaveLength(0);
    f.event('ready');
    f.event('ready');
    expect(record.mock.calls.flat().filter(e => e.stage === 'install')).toEqual([
      { type: 'update_delivery', stage: 'install', result: 'failure', targetVersion: '1.5.2' },
      { type: 'update_delivery', stage: 'install', result: 'handed_off', targetVersion: '1.5.2' },
    ]);
    if (mode === 'replaced') {
      const restart = f.create().driver;
      mocks.fetch.mockRejectedValue(Error('offline'));
      await restart.checkForUpdates();
      expect(await restart.restoreDownloadedUpdate()).toBe(true);
      expect(await readFile(f.archive)).toEqual(Buffer.alloc(f.bytes.length));
    }
  } finally { await service.dispose(); }
});
it('same-version/downgrade offers do not download or start native installation', async () => {
  const f = setup();
  mocks.version = '0.2.3';
  const none = vi.fn();
  f.driver.on('update-not-available', none);
  await f.driver.checkForUpdates();
  expect(none).toHaveBeenCalledOnce();
  await expect(f.driver.downloadUpdate()).rejects.toThrow();
  expect(f.native.begin).not.toHaveBeenCalled();
});
it('native rejection keeps the app running and surfaces a failure', async () => {
  const f = setup();
  const error = vi.fn();
  f.driver.on('error', error);
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  f.driver.quitAndInstall();
  await vi.waitFor(() => expect(f.native.begin).toHaveBeenCalledOnce());
  f.event('error');
  expect(error).toHaveBeenCalledOnce();
  expect(mocks.quit).not.toHaveBeenCalled();
  expect(f.native.commit).not.toHaveBeenCalled();
});
it.each(['begin', 'commit'] as const)('closes the old feed and retries after synchronous native %s failure', async (stage) => {
  const f = setup();
  const failed = vi.fn();
  f.driver.on('error', failed);
  f.native[stage].mockImplementationOnce(() => { throw Error('synthetic native failure'); });
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  if (stage === 'begin') await expect(f.driver.quitAndInstall()).rejects.toThrow('synthetic');
  else {
    await f.driver.quitAndInstall();
    f.event('ready');
  }
  const [oldFeed, oldCallback] = f.native.begin.mock.calls[0];
  expect(failed).toHaveBeenCalledOnce();
  await expect(fetch(oldFeed)).rejects.toThrow();
  await f.driver.quitAndInstall();
  oldCallback({ type: 'error' });
  const response = await fetch(f.native.begin.mock.calls[1][0]);
  expect(await response.text()).toContain('<sparkle:version>');
  f.event('ready');
  f.event('quit');
  expect(mocks.quit).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledOnce();
});
it('persists hourly checks and original success time across restart and clock rollback, while force performs one real check', async () => {
  const f = setup();
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  await Promise.all([f.driver.checkForUpdates(), f.driver.checkForUpdates()]);
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(mocks.fetch).toHaveBeenNthCalledWith(1, regionLookup, expect.objectContaining({ credentials: 'omit' }));
  await f.driver.dispose();
  now -= 1000;
  const restart = f.create();
  await restart.driver.checkForUpdates();
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(restart.driver.lastCheckedAt()).toBe(1_800_000_000_000);
  await restart.driver.checkForUpdates(true);
  expect(mocks.fetch).toHaveBeenCalledTimes(6);
  now += updateInterval;
  await restart.driver.checkForUpdates();
  expect(mocks.fetch).toHaveBeenCalledTimes(9);
});
it('preserves the complete authenticated offer through cache reload and download', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  const fresh = JSON.parse(await readFile(f.stateFile, 'utf8')).info;
  expect(fresh.files).toEqual([
    { ...f.update, voxcueSignature: f.metadata.files[0].voxcueSignature },
  ]);
  await f.driver.dispose();
  mocks.fetch.mockClear();
  const restart = f.create();
  await restart.driver.checkForUpdates();
  expect(mocks.fetch).not.toHaveBeenCalled();
  await restart.driver.downloadUpdate();
  expect(mocks.fetch).toHaveBeenCalledOnce();
  const cached = JSON.parse(await readFile(f.stateFile, 'utf8'));
  expect(cached.completed).toEqual({
    ...fresh, archiveIdentity: archiveDownload.partialIdentity(await lstat(f.archive, { bigint: true })),
  });
  expect(await readFile(f.archive)).toEqual(f.bytes);
});
it('persists failed attempts and refuses to reuse a previous verified offer after a failed forced check', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  mocks.fetch.mockRejectedValue(Error('offline'));
  await expect(f.driver.checkForUpdates(true)).rejects.toThrow('offline');
  await expect(f.driver.downloadUpdate()).rejects.toThrow('No newer verified update');
  const restart = f.create();
  const calls = mocks.fetch.mock.calls.length;
  await expect(restart.driver.checkForUpdates()).rejects.toThrow('hourly');
  expect(mocks.fetch).toHaveBeenCalledTimes(calls);
  expect(f.native.begin).not.toHaveBeenCalled();
});
it('restores a complete newer archive after the TTL with auto-download disabled and no network; force still checks remotely', async () => {
  const f = setup();
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  await f.driver.dispose();
  now += updateInterval + 1;
  mocks.fetch.mockClear();
  mocks.fetch.mockRejectedValue(Error('offline'));
  const restart = f.create();
  restart.driver.autoDownload = false;
  const verify = vi.spyOn(archiveDownload, 'verifyDownload');
  await restart.driver.checkForUpdates();
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(true);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(restart.native.begin).not.toHaveBeenCalled();
  expect(restart.driver.lastCheckedAt()).toBe(1_800_000_000_000);
  await expect(restart.driver.checkForUpdates(true)).rejects.toThrow('offline');
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(mocks.fetch).toHaveBeenNthCalledWith(2,
    expect.stringContaining(githubIndex + '?'),
    expect.objectContaining({ credentials: 'omit' }),
  );
  expect(mocks.fetch).toHaveBeenNthCalledWith(3, cnbReleaseIndex, expect.objectContaining({ credentials: 'omit' }));
});
it('rechecks a cached archive replaced between startup verification and restore', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  await f.driver.dispose();
  const restart = f.create();
  await restart.driver.checkForUpdates();
  await writeFile(f.archive, Buffer.alloc(f.bytes.length, 42));
  const verify = vi.spyOn(archiveDownload, 'verifyDownload');
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(false);
  expect(verify).toHaveBeenCalledOnce();
});
it('a complete installed version does not block a new hourly remote check', async () => {
  const f = setup();
  let now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  await f.driver.dispose();
  now += updateInterval;
  mocks.version = '0.2.2';
  mocks.fetch.mockClear();
  const restart = f.create();
  await restart.driver.checkForUpdates();
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(false);
});
it.each(['signature', 'platform', 'key', 'json'])(
  'rejects %s cache tampering before network or native installation',
  async (mode) => {
    const f = setup();
    await f.driver.checkForUpdates();
    await f.driver.downloadUpdate();
    await f.driver.dispose();
    const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
    let key: string | undefined;
    if (mode === 'signature')
      state.completed.files[0].voxcueSignature = Buffer.alloc(64).toString('base64');
    if (mode === 'platform') state.target = 'windows-x64';
    if (mode === 'key') key = Buffer.alloc(32).toString('base64');
    await writeFile(f.stateFile, mode === 'json' ? '{broken' : JSON.stringify(state));
    mocks.fetch.mockClear();
    const restart = f.create(key);
    await expect(restart.driver.checkForUpdates()).rejects.toThrow();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(restart.native.begin).not.toHaveBeenCalled();
  },
);
it.each(['size', 'digest'])('downloads the same version after %s damage to the owned ZIP', async (mode) => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  await f.driver.dispose();
  await writeFile(f.archive, mode === 'size' ? 'short' : Buffer.alloc(f.bytes.length));
  const restart = f.create();
  mocks.fetch.mockClear();
  await restart.driver.checkForUpdates();
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(false);
  expect(mocks.fetch).not.toHaveBeenCalled();
  await restart.driver.downloadUpdate();
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(await readFile(f.archive)).toEqual(f.bytes);
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(true);
  expect(restart.native.begin).not.toHaveBeenCalled();
});
it('aborting a stream waits for cancellation, removes its owned partial, retains unrelated files, and persists automatic cooldown', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  mocks.fetch.mockClear();
  const cancelled = vi.fn();
  mocks.fetch.mockImplementationOnce(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]));
          },
          cancel: cancelled,
        }),
      ),
  );
  const controller = new AbortController();
  const ready = vi.fn();
  f.driver.on('update-downloaded', ready);
  const outcome = f.driver.downloadUpdate(controller.signal).catch((error: Error) => error);
  await vi.waitFor(async () => expect((await readFile(f.archive + '.partial')).length).toBe(1));
  const keep = path.join(f.cache, 'archives', 'keep.txt');
  await writeFile(keep, 'unrelated');
  controller.abort();
  expect((await outcome).name).toBe('AbortError');
  await expect(access(f.archive + '.partial')).rejects.toThrow();
  expect(cancelled).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([f.asset('github')]);
  expect(await readFile(keep, 'utf8')).toBe('unrelated');
  const restart = f.create();
  expect(restart.driver.isAutomaticDownloadAllowed()).toBe(false);
  await restart.driver.checkForUpdates();
  mocks.fetch.mockImplementation(f.fetcher);
  await restart.driver.downloadUpdate();
  expect(await readFile(f.archive)).toEqual(f.bytes);
  await restart.driver.checkForUpdates(true);
  expect(restart.driver.isAutomaticDownloadAllowed()).toBe(true);
});
it.each(['owned', 'legacy', 'replaced'])('recovers the %s partial after a crash and permits manual download', async (mode) => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.dispose();
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  state.download = state.info;
  const partial = f.archive + '.partial';
  const handle = await open(partial, 'wx', 0o600);
  try {
    if (mode !== 'legacy') state.partial = { identity: archiveDownload.partialIdentity(await handle.stat({ bigint: true })) };
    await handle.writeFile('unfinished');
  } finally { await handle.close(); }
  if (mode === 'replaced') {
    await rename(partial, partial + '.saved');
    await writeFile(partial, 'third party', { mode: 0o600 });
  }
  await writeFile(f.stateFile, JSON.stringify(state));
  const restart = f.create();
  await restart.driver.checkForUpdates();
  expect(restart.driver.isAutomaticDownloadAllowed()).toBe(false);
  expect(JSON.parse(await readFile(f.stateFile, 'utf8')).download).toBeUndefined();
  await restart.driver.downloadUpdate();
  if (mode === 'owned') await expect(access(partial)).rejects.toMatchObject({ code: 'ENOENT' });
  else expect(await readFile(partial, 'utf8')).toBe(mode === 'legacy' ? 'unfinished' : 'third party');
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(true);
});
it('dispose aborts and waits for an active read without late events, and repeated calls share one barrier', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  const cancelled = vi.fn();
  mocks.fetch.mockImplementationOnce(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]));
          },
          cancel: cancelled,
        }),
      ),
  );
  const ready = vi.fn();
  f.driver.on('update-downloaded', ready);
  const outcome = f.driver.downloadUpdate().catch((error: Error) => error);
  await vi.waitFor(async () => expect((await readFile(f.archive + '.partial')).length).toBe(1));
  const disposal = f.driver.dispose();
  expect(f.driver.dispose()).toBe(disposal);
  await disposal;
  expect((await outcome).name).toBe('AbortError');
  expect(cancelled).toHaveBeenCalledOnce();
  expect(ready).not.toHaveBeenCalled();
  await expect(access(f.archive + '.partial')).rejects.toThrow();
  expect(f.create().driver.isAutomaticDownloadAllowed()).toBe(false);
});
it('preserves an unknown cleanup directory and retries in an exclusive slot', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.dispose();
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  state.download = state.info;
  await writeFile(f.stateFile, JSON.stringify(state));
  await mkdir(f.archive + '.partial');
  await writeFile(path.join(f.archive + '.partial', 'keep.txt'), 'unknown');
  const restart = f.create();
  await restart.driver.checkForUpdates();
  expect(restart.driver.isAutomaticDownloadAllowed()).toBe(false);
  await restart.driver.downloadUpdate();
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(true);
  expect(await readFile(path.join(f.archive + '.partial', 'keep.txt'), 'utf8')).toBe('unknown');
});

it('cleans ordinary checksum failures durably without imposing an interruption cooldown', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  mocks.fetch.mockClear();
  mocks.fetch.mockImplementation(async () => new Response(Buffer.alloc(f.bytes.length)));
  await expect(f.driver.downloadUpdate()).rejects.toThrow('checksum');
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([f.asset('github'), f.asset('cnb')]);
  await expect(access(f.archive + '.partial')).rejects.toThrow();
  await expect(access(f.archive)).rejects.toThrow();
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  expect(state.download).toBeUndefined();
  expect(state.notBefore).toBe(0);
  expect(f.create().driver.isAutomaticDownloadAllowed()).toBe(true);
});

it.each([
  { country: 'GB', preferred: 'github', mirror: 'cnb', failure: 'truncated body' },
  { country: 'CN', preferred: 'cnb', mirror: 'github', failure: 'invalid checksum' },
  { country: 'GB', preferred: 'github', mirror: 'cnb', failure: 'connection reset' },
] as const)('restarts the same verified ZIP on $mirror after $failure', async ({ country, preferred, mirror, failure }) => {
  const f = setup(Buffer.alloc(200, 42));
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url === regionLookup) return new Response(`loc=${country}\n`);
    if (url !== f.asset(preferred)) return f.fetcher(url);
    if (failure === 'connection reset') throw Error('Connection reset');
    return new Response(failure === 'truncated body' ? f.bytes.subarray(0, 1) : Buffer.alloc(f.bytes.length));
  });
  const ready = vi.fn();
  const methods = vi.fn();
  const progress: number[] = [];
  f.driver.on('update-downloaded', ready);
  f.driver.on('download-progress', ({ percent }) => progress.push(percent));
  await f.driver.checkForUpdates();
  mocks.fetch.mockClear();
  await f.driver.downloadUpdate(undefined, methods);
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([f.asset(preferred), f.asset(mirror)]);
  for (const [, init] of mocks.fetch.mock.calls) expect(init).toMatchObject({ credentials: 'omit' });
  expect(progress.slice(-2)).toEqual([0, 100]);
  expect(methods).toHaveBeenCalledExactlyOnceWith('full');
  expect(ready).toHaveBeenCalledOnce();
  expect(await readFile(f.archive)).toEqual(f.bytes);
  await expect(access(f.archive + '.partial')).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  { country: 'GB', preferred: 'github', mirror: 'cnb' },
  { country: 'CN', preferred: 'cnb', mirror: 'github' },
] as const)('uses the same release on $mirror when the $preferred manifest signature is invalid', async ({ country, preferred, mirror }) => {
  const f = setup();
  const preferredManifest = f.asset(preferred, 'latest-mac.yml');
  const mirrorManifest = f.asset(mirror, 'latest-mac.yml');
  mocks.fetch.mockImplementation(async (url: string) => {
    if (url === regionLookup) return new Response(`loc=${country}\n`);
    if (url !== preferredManifest) return f.fetcher(url);
    const metadata = structuredClone(f.metadata);
    metadata.files[0].voxcueSignature = Buffer.alloc(64).toString('base64');
    return Response.json(metadata);
  });
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    regionLookup,
    preferred === 'cnb' ? cnbReleaseIndex : expect.stringContaining(githubIndex + '?'),
    preferredManifest, mirrorManifest, f.asset(mirror),
  ]);
  expect(await readFile(f.archive)).toEqual(f.bytes);
});

it('preserves a foreign final file that appears during an interrupted download and retries independently', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  const controller = new AbortController();
  mocks.fetch.mockImplementationOnce(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array([1]));
          },
        }),
      ),
  );
  const outcome = f.driver.downloadUpdate(controller.signal).catch((error: Error) => error);
  await vi.waitFor(async () => expect((await readFile(f.archive + '.partial')).length).toBe(1));
  await writeFile(f.archive, 'incomplete final');
  controller.abort();
  expect((await outcome).name).toBe('AbortError');
  await expect(access(f.archive + '.partial')).rejects.toThrow();
  expect(await readFile(f.archive, 'utf8')).toBe('incomplete final');
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  expect(state.download).toBeUndefined();
  expect(state.notBefore).toBeGreaterThan(Date.now());
  await f.driver.downloadUpdate();
  expect(await f.driver.restoreDownloadedUpdate()).toBe(true);
  expect(await readFile(f.archive, 'utf8')).toBe('incomplete final');
});

it('disposal aborts an active release read and persists its failed-attempt limit without late availability', async () => {
  const f = setup();
  const cancelled = vi.fn();
  mocks.fetch.mockImplementationOnce(
    async () => new Response(new ReadableStream({ cancel: cancelled })),
  );
  const available = vi.fn();
  f.driver.on('update-available', available);
  const outcome = f.driver.checkForUpdates().catch((error: Error) => error);
  await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
  await f.driver.dispose();
  expect((await outcome).name).toBe('AbortError');
  expect(cancelled).toHaveBeenCalledOnce();
  expect(available).not.toHaveBeenCalled();
  const restart = f.create();
  await expect(restart.driver.checkForUpdates()).rejects.toThrow('hourly');
  expect(mocks.fetch).toHaveBeenCalledOnce();
});
it('aborted local restoration does not start native installation or discard a complete archive', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  const controller = new AbortController();
  controller.abort();
  await expect(f.driver.restoreDownloadedUpdate(controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(f.native.begin).not.toHaveBeenCalled();
  expect(await readFile(f.archive)).toEqual(f.bytes);
});

it.each(['missing', 'invalid'])('does not adopt an existing signed ZIP when a download identity is %s', async (mode) => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.dispose();
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  await writeFile(f.archive, f.bytes, { mode: 0o600 });
  const original = archiveDownload.partialIdentity(await lstat(f.archive, { bigint: true }));
  state.download = state.info;
  if (mode === 'invalid') state.partial = { identity: 'invalid' };
  await writeFile(f.stateFile, JSON.stringify(state));
  mocks.fetch.mockClear();
  const { driver, native } = f.create();
  await driver.checkForUpdates();
  expect(await driver.restoreDownloadedUpdate()).toBe(false);
  expect(() => driver.quitAndInstall()).toThrow('No verified');
  expect(native.begin).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
  const recovered = JSON.parse(await readFile(f.stateFile, 'utf8'));
  expect(recovered.download).toBeUndefined();
  expect(recovered.completed).toBeUndefined();
  expect(driver.isAutomaticDownloadAllowed()).toBe(false);
  await driver.downloadUpdate();
  expect(mocks.fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(await readFile(f.stateFile, 'utf8')).completed.archiveSlot).toMatch(/^[a-f0-9]{32}$/);
  expect(archiveDownload.partialIdentity(await lstat(f.archive, { bigint: true }))).toBe(original);
  expect(await readFile(f.archive)).toEqual(f.bytes);
});

it('reuses an authenticated legacy completion offline without granting cleanup rights', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.dispose();
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  await writeFile(f.archive, f.bytes, { mode: 0o600 });
  await writeFile(f.stateFile, JSON.stringify({ ...state, completed: state.info }));
  mocks.fetch.mockClear();
  const restart = f.create();
  await restart.driver.checkForUpdates();
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(true);
  expect(mocks.fetch).not.toHaveBeenCalled();
  await restart.driver.dispose();
  mocks.version = '0.2.3';
  await f.create().driver.checkForUpdates();
  expect(await readFile(f.archive)).toEqual(f.bytes);
  await expect(access(path.join(f.cache, 'archive-ownership-v1.json'))).rejects.toMatchObject({ code: 'ENOENT' });
});

async function crashAfterPublication(slot?: string, linked = false) {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.dispose();
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  const file = slot ? path.join(path.dirname(f.archive), slot + '-' + f.update.url) : f.archive;
  if (slot) await writeFile(f.archive, 'pre-existing original');
  const handle = await open(file + '.partial', 'wx', 0o600);
  try {
    state.partial = { identity: archiveDownload.partialIdentity(await handle.stat({ bigint: true })), slot };
    await writeFile(f.stateFile, JSON.stringify({ ...state, download: state.info }));
    await handle.writeFile(f.bytes);
    await handle.sync();
  } finally { await handle.close(); }
  await link(file + '.partial', file);
  if (!linked) await unlink(file + '.partial');
  return { f, file };
}

it.each([false, true])('verifies a crash-published archive once across check and restore (forced: %s)', async (force) => {
  const { f } = await crashAfterPublication();
  mocks.fetch.mockClear();
  const restart = f.create();
  const verify = vi.spyOn(archiveDownload, 'verifyDownload');
  await restart.driver.checkForUpdates(force);
  expect(await restart.driver.restoreDownloadedUpdate()).toBe(true);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(mocks.fetch).toHaveBeenCalledTimes(force ? 3 : 0);
  expect(await readFile(f.archive)).toEqual(f.bytes);
  const recovered = JSON.parse(await readFile(f.stateFile, 'utf8'));
  expect(recovered.download).toBeUndefined();
  expect(recovered.completed.version).toBe('0.2.2');
  expect(recovered.completed.archiveIdentity).toBe(archiveDownload.partialIdentity(await lstat(f.archive, { bigint: true })));
  expect(recovered.notBefore).toBe(0);
});

it('quits during journal verification without rereading the ZIP and resumes recovery next launch', async () => {
  const { f } = await crashAfterPublication();
  const original = archiveDownload.verifyDownload;
  const verifying = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const verify = vi.spyOn(archiveDownload, 'verifyDownload').mockImplementationOnce(async (...args) => {
    verifying.resolve();
    await resume.promise;
    return original(...args);
  });
  const restart = f.create().driver;
  const check = restart.checkForUpdates().catch((error: Error) => error.name);
  await verifying.promise;
  const quit = restart.dispose();
  resume.resolve();
  expect(await check).toBe('AbortError');
  await quit;
  expect(verify).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(f.stateFile, 'utf8')).download.version).toBe(f.update.version);
  const next = f.create().driver;
  await next.checkForUpdates();
  expect(await next.restoreDownloadedUpdate()).toBe(true);
});

it.each([true, false])('recovers ownership after exclusive publication (partial still linked: %s)', async (linked) => {
  const { f, file } = await crashAfterPublication(randomUUID().replaceAll('-', ''), linked);
  const restart = f.create().driver;
  mocks.fetch.mockRejectedValue(Error('offline'));
  await restart.checkForUpdates();
  expect(await restart.restoreDownloadedUpdate()).toBe(true);
  await expect(access(file + '.partial')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(file)).toEqual(f.bytes);
  await restart.dispose();
  mocks.version = '0.2.3';
  await f.create().driver.checkForUpdates();
  await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(f.archive, 'utf8')).toBe('pre-existing original');
});

it.each(['truncated', 'unknown', 'oversized', 'invalid-signature', 'invalid-slot'] as const)(
  'isolates damaged ownership metadata (%s) before recovering a verified pending ZIP offline', async mode => {
    const { f } = await crashAfterPublication();
    const record = path.join(f.cache, 'archive-ownership-v1.json');
    const { download, partial } = JSON.parse(await readFile(f.stateFile, 'utf8'));
    const slot = randomUUID().replaceAll('-', '');
    const unrelated = path.join(path.dirname(f.archive), slot + '-' + f.update.url);
    await writeFile(unrelated, f.bytes, { mode: 0o600 });
    const stat = await lstat(unrelated);
    const item = { ...download, slot, fileIdentity: [stat.dev, stat.ino, stat.birthtimeMs].join('/') };
    const broken = structuredClone(item);
    if (mode === 'invalid-signature') broken.files[0].voxcueSignature = Buffer.alloc(64).toString('base64');
    if (mode === 'invalid-slot') broken.slot = '../';
    const raw = JSON.stringify({ version: mode === 'unknown' ? 99 : 1, items: [item, broken] });
    const damaged = mode === 'truncated' ? raw.slice(0, -1) : mode === 'oversized' ? raw.padEnd(256 * 1024 + 1) : raw;
    await writeFile(record, damaged, { mode: 0o600 });
    mocks.fetch.mockClear();
    mocks.fetch.mockRejectedValue(Error('offline'));
    const { driver, native } = f.create();
    await driver.checkForUpdates();
    expect(await driver.restoreDownloadedUpdate()).toBe(true);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(native.begin).not.toHaveBeenCalled();
    const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
    expect(state.completed.archiveIdentity).toBe(partial.identity);
    expect(state.download).toBeUndefined();
    expect(JSON.parse(await readFile(record, 'utf8')).items).toHaveLength(1);
    const saved = (await readdir(f.cache)).filter(name => name.startsWith(path.basename(record) + '.') && name.endsWith('.recovery'));
    expect(saved).toHaveLength(1);
    expect(await readFile(path.join(f.cache, saved[0]), 'utf8')).toBe(damaged);
    await driver.dispose();
    mocks.version = '0.2.3';
    await f.create().driver.checkForUpdates();
    await expect(access(f.archive)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(unrelated)).toEqual(f.bytes);
  },
);

it.each(['corrupt', 'replaced'] as const)(
  'does not adopt or discard a %s pending ZIP while isolating a damaged receipt', async mode => {
    const { f } = await crashAfterPublication();
    const record = path.join(f.cache, 'archive-ownership-v1.json');
    await writeFile(record, '{broken', { mode: 0o600 });
    if (mode === 'replaced') await rename(f.archive, f.archive + '.saved');
    const contents = mode === 'replaced' ? f.bytes : Buffer.alloc(f.bytes.length);
    await writeFile(f.archive, contents, { mode: 0o600 });
    const { driver, native } = f.create();
    await driver.checkForUpdates();
    expect(await driver.restoreDownloadedUpdate()).toBe(false);
    expect(() => driver.quitAndInstall()).toThrow('No verified');
    expect(native.begin).not.toHaveBeenCalled();
    expect(await readFile(f.archive)).toEqual(contents);
    expect(JSON.parse(await readFile(f.stateFile, 'utf8')).completed).toBeUndefined();
    await expect(access(record)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it.each(['symlink', 'hardlink', 'permissions', 'read-failure', 'rename-failure'] as const)(
  'leaves the recovery journal intact on %s during ownership recovery', async mode => {
    const { f } = await crashAfterPublication();
    const record = path.join(f.cache, 'archive-ownership-v1.json');
    const original = await readFile(f.stateFile);
    await writeFile(record, '{invalid', { mode: 0o600 });
    if (mode === 'symlink') {
      await rename(record, record + '.original');
      await symlink(record + '.original', record);
    } else if (mode === 'hardlink') await link(record, record + '.original');
    else if (mode === 'permissions') await chmod(record, 0o644);
    else if (mode === 'read-failure') {
      const openFile = archiveDownload.openArchive;
      vi.spyOn(archiveDownload, 'openArchive').mockImplementation(async file => {
        if (file === record) throw Object.assign(Error('synthetic read failure'), { code: 'EIO' });
        return openFile(file);
      });
    } else vi.mocked(rename).mockRejectedValueOnce(Object.assign(Error('synthetic rename failure'), { code: 'EBUSY' }));
    const { driver, native } = f.create();
    await expect(driver.checkForUpdates()).rejects.toThrow(mode.endsWith('failure') ? 'synthetic' : 'Unsafe');
    expect(() => driver.quitAndInstall()).toThrow('No verified');
    expect(native.begin).not.toHaveBeenCalled();
    expect(await readFile(f.stateFile)).toEqual(original);
    expect(await readFile(f.archive)).toEqual(f.bytes);
    expect(await readFile(record, 'utf8')).toBe('{invalid');
    expect((await readdir(f.cache)).some(name => name.endsWith('.recovery'))).toBe(false);
  },
);

it.each(['empty', 'filled', 'replaced'])('retires only a newly claimed empty partial after failed registration (%s)', async (mode) => {
  const f = setup();
  await f.driver.checkForUpdates();
  mocks.fetch.mockClear();
  const partial = f.archive + '.partial';
  vi.spyOn(UpdateCache.prototype, 'recordPartial').mockImplementationOnce(async () => {
    if (mode === 'replaced') await rename(partial, partial + '.saved');
    if (mode !== 'empty') await writeFile(partial, 'keep replacement', { mode: 0o600 });
    throw Error('synthetic journal write failure');
  });
  await expect(f.driver.downloadUpdate()).rejects.toThrow('journal write failure');
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([f.asset('github')]);
  await f.driver.downloadUpdate();
  expect(await f.driver.restoreDownloadedUpdate()).toBe(true);
  if (mode === 'empty') await expect(access(partial)).rejects.toMatchObject({ code: 'ENOENT' });
  else expect(await readFile(partial, 'utf8')).toBe('keep replacement');
});

it('retries failed ownership recording in the same process without downloading twice', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  await writeFile(f.archive, 'preserve occupied destination');
  const record = vi.spyOn(MacArchiveOwnership.prototype, 'record').mockRejectedValue(Error('synthetic save failure'));
  await expect(f.driver.downloadUpdate()).rejects.toThrow('save failure');
  expect(JSON.parse(await readFile(f.stateFile, 'utf8')).partial.slot).toMatch(/^[a-f0-9]{32}$/);
  record.mockRestore();
  const method = vi.fn();
  await f.driver.downloadUpdate(undefined, method);
  expect(method).toHaveBeenCalledExactlyOnceWith('cached');
  expect(await f.driver.restoreDownloadedUpdate()).toBe(true);
  expect(mocks.fetch.mock.calls.filter(([url]) => url.endsWith('.zip'))).toHaveLength(1);
  expect(await readFile(f.archive, 'utf8')).toBe('preserve occupied destination');
});

it.each(['64th', '65th', 'bytes', 'same name'] as const)(
  'keeps every authenticated ZIP traceable across a restart at the %s boundary',
  async (boundary) => {
    const first = setup();
    await first.driver.checkForUpdates();
    await first.driver.dispose();
    const { info } = JSON.parse(await readFile(first.stateFile, 'utf8'));
    const count = boundary === '64th' ? 63 : boundary === '65th' ? 64 : 2;
    const paths: string[] = [];
    const items = [];
    for (let i = 0; i < count; i++) {
      const slot = i.toString(16).padStart(32, '0');
      const file = path.join(path.dirname(first.archive), slot + '-' + first.update.url);
      await writeFile(file, first.bytes, { mode: 0o600 });
      const stat = await lstat(file);
      items.push({ ...info, slot, fileIdentity: [stat.dev, stat.ino, stat.birthtimeMs].join('/') });
      paths.push(file);
    }
    const record = path.join(first.cache, 'archive-ownership-v1.json');
    const serialize = () => JSON.stringify({ version: 1, items });
    if (boundary === 'bytes') items[0].padding = 'x'.repeat(256 * 1024 - Buffer.byteLength(serialize()) - 64);
    await writeFile(record, serialize(), { mode: 0o600 });
    const next = boundary === 'same name' ? first : setup(undefined, '0.2.3', first.pair);
    const { driver } = first.create();
    await driver.checkForUpdates(true);
    await driver.downloadUpdate();
    await driver.dispose();
    paths.push(path.join(path.dirname(first.archive), next.update.url));
    expect((await lstat(record)).size).toBeLessThanOrEqual(256 * 1024);
    const reopened = first.create().driver;
    mocks.fetch.mockRejectedValue(Error('offline'));
    await reopened.checkForUpdates();
    expect(await reopened.restoreDownloadedUpdate()).toBe(true);
    await reopened.dispose();
    const pages = (await readdir(first.cache)).filter(name => name.startsWith('archive-ownership-v1-'));
    expect(pages).toHaveLength(boundary === '65th' || boundary === 'bytes' ? 1 : 0);
    for (const page of pages) {
      const ownership = new MacArchiveOwnership(first.cache, first.publicKey);
      const slot = await ownership.slot(first.update.url, first.update.sha512);
      expect(slot).toBe(items.at(-1).slot);
      const file = path.join(first.cache, page);
      const original = await readFile(file);
      await writeFile(file, Buffer.concat([original, Buffer.from(' ')]));
      expect(await ownership.slot(first.update.url, first.update.sha512)).toBeUndefined();
      await ownership.collect('0.2.3', () => false, new AbortController().signal);
      expect(await readFile(paths[0])).toEqual(first.bytes);
      await writeFile(file, original);
    }
    mocks.version = '0.2.4';
    await first.create().driver.checkForUpdates();
    for (const file of paths) await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const page of pages) await expect(access(path.join(first.cache, page))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('preserves registration on one failed unlink while retiring other ZIPs and retaining the baseline', async () => {
  const first = setup();
  const files = [];
  for (const version of ['0.2.2', '0.2.3', '0.2.4']) {
    const target = setup(undefined, version, first.pair);
    const { driver } = first.create();
    await driver.checkForUpdates(true);
    await driver.downloadUpdate();
    await driver.dispose();
    files.push(path.join(path.dirname(first.archive), target.update.url));
  }
  mocks.version = '0.2.4';
  const { driver } = first.create();
  const record = path.join(first.cache, 'archive-ownership-v1.json');
  const retained = async () => JSON.parse(await readFile(record, 'utf8')).items.map((item: { version: string }) => item.version);
  vi.mocked(unlink).mockRejectedValueOnce(Object.assign(Error('busy'), { code: 'EBUSY' }));
  await driver.checkForUpdates();
  expect(await retained()).toEqual(['0.2.2', '0.2.4']);
  expect(await readFile(files[0])).toEqual(first.bytes);
  await expect(access(files[1])).rejects.toMatchObject({ code: 'ENOENT' });
  await driver.checkForUpdates();
  await expect(access(files[0])).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await retained()).toEqual(['0.2.4']);
  expect(await readFile(files[2])).toEqual(first.bytes);
});

it.each(['unlink', 'ownership', 'completion'] as const)('leaves a retryable journal after %s fails after publication', async (step) => {
  const f = setup();
  await f.driver.checkForUpdates();
  const ready = vi.fn();
  f.driver.on('update-downloaded', ready);
  const failure = Error('interrupted publication');
  if (step === 'unlink') vi.mocked(unlink).mockRejectedValueOnce(failure);
  else if (step === 'ownership') vi.spyOn(MacArchiveOwnership.prototype, 'record').mockRejectedValueOnce(failure);
  else vi.spyOn(UpdateCache.prototype, 'completeDownload').mockRejectedValueOnce(failure);
  await expect(f.driver.downloadUpdate()).rejects.toThrow(failure.message);
  expect(ready).not.toHaveBeenCalled();
  expect(() => f.driver.quitAndInstall()).toThrow('No verified');
  const state = JSON.parse(await readFile(f.stateFile, 'utf8'));
  expect(state.partial.identity).toBe(archiveDownload.partialIdentity(await lstat(f.archive, { bigint: true })));
  expect(state.completed).toBeUndefined();
  await f.driver.dispose();
  mocks.fetch.mockClear();
  mocks.fetch.mockRejectedValue(Error('offline'));
  const { driver } = f.create();
  await driver.checkForUpdates();
  expect(await driver.restoreDownloadedUpdate()).toBe(true);
  expect(mocks.fetch).not.toHaveBeenCalled();
  expect(JSON.parse(await readFile(path.join(f.cache, 'archive-ownership-v1.json'), 'utf8')).items).toHaveLength(1);
});

it('does not adopt a matching replacement after a crash before recording an unslotted ZIP', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  vi.spyOn(MacArchiveOwnership.prototype, 'record').mockRejectedValueOnce(Error('interrupted'));
  await expect(f.driver.downloadUpdate()).rejects.toThrow('interrupted');
  await f.driver.dispose();
  await rename(f.archive, f.archive + '.saved');
  await writeFile(f.archive, f.bytes, { mode: 0o600 });
  const { driver } = f.create();
  await driver.checkForUpdates();
  expect(await driver.restoreDownloadedUpdate()).toBe(false);
  await driver.downloadUpdate();
  expect(JSON.parse(await readFile(f.stateFile, 'utf8')).completed.archiveSlot).toMatch(/^[a-f0-9]{32}$/);
  expect(await readFile(f.archive)).toEqual(f.bytes);
});

it.each(['receipt', 'replacement', 'permission'] as const)('blocks %s changes before installation and offline restore', async (mode) => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  if (mode === 'receipt') await unlink(path.join(f.cache, 'archive-ownership-v1.json'));
  if (mode === 'replacement') {
    await rename(f.archive, f.archive + '.saved');
    await writeFile(f.archive, f.bytes, { mode: 0o600 });
  }
  if (mode === 'permission') await chmod(f.archive, 0o644);
  await expect(f.driver.quitAndInstall()).rejects.toThrow('ownership');
  expect(f.native.begin).not.toHaveBeenCalled();
  await f.driver.dispose();
  const { driver } = f.create();
  await driver.checkForUpdates();
  expect(await driver.restoreDownloadedUpdate()).toBe(false);
  await driver.downloadUpdate();
  expect(await driver.restoreDownloadedUpdate()).toBe(true);
  expect(JSON.parse(await readFile(f.stateFile, 'utf8')).completed.archiveSlot).toMatch(/^[a-f0-9]{32}$/);
  expect(await readFile(f.archive)).toEqual(f.bytes);
});

it('bounds tiny-chunk progress notifications while publishing the first bytes and 100 percent', async () => {
  const f = setup(Buffer.alloc(4000, 0x5a));
  mocks.fetch.mockImplementation(async (url: string) =>
    url.endsWith('.zip')
      ? new Response(
          new ReadableStream({
            start(controller) {
              for (let offset = 0; offset < f.bytes.length; offset++)
                controller.enqueue(f.bytes.subarray(offset, offset + 1));
              controller.close();
            },
          }),
        )
      : f.fetcher(url),
  );
  const progress = vi.fn();
  f.driver.on('download-progress', progress);
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  expect(progress.mock.calls.length).toBeLessThanOrEqual(101);
  expect(progress.mock.calls[0][0].percent).toBe(100 / f.bytes.length);
  expect(progress.mock.calls.at(-1)![0].percent).toBe(100);
  const notifications = progress.mock.calls.length;
  await f.driver.dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(progress).toHaveBeenCalledTimes(notifications);
  expect(await readFile(f.archive)).toEqual(f.bytes);
});

it('retains the installed ZIP as the differential baseline and reclaims only superseded owned ZIPs', async () => {
  const f = setup();
  await f.driver.checkForUpdates();
  await f.driver.downloadUpdate();
  await f.driver.dispose();
  const unknown = path.join(f.cache, 'archives', 'VoxCue-0.1.0-arm64.zip');
  await writeFile(unknown, 'protected unknown recovery baseline');
  mocks.version = f.update.version;
  const next = f.create();
  await next.driver.checkForUpdates();
  expect(await readFile(f.archive)).toEqual(f.bytes);
  await next.driver.dispose();
  mocks.version = '0.2.3';
  await f.create().driver.checkForUpdates();
  await expect(access(f.archive)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(unknown, 'utf8')).toBe('protected unknown recovery baseline');
});

it('restores the older baseline plan after a restart and upgrades directly to the same target ZIP', async () => {
  mocks.version = '1.5.1';
  const base = Buffer.alloc(4096, 23);
  const suffix = Buffer.from('end');
  const f = setup(Buffer.concat([base, suffix]), '1.5.5');
  const plan = Buffer.from(JSON.stringify([[0, 0, base.length]]));
  const signPlan = (version: string, url: string) => {
    const delta = {
      base: { version, size: base.length, sha512: createHash('sha512').update(base).digest('base64') },
      url,
      size: plan.length,
      sha512: createHash('sha512').update(plan).digest('base64'),
    };
    return { ...delta, signature: sign(null, macDeltaPayload(f.update, delta), f.pair.privateKey).toString('base64') };
  };
  const delta = signPlan('1.5.3', macDeltaName(f.update.url));
  const olderDelta = signPlan(mocks.version, macDeltaName(f.update.url, mocks.version));
  Object.assign(f.metadata.files[0], { delta, olderDelta });
  mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === f.asset('github', olderDelta.url)) return new Response(plan);
    if (url === f.asset('github')) {
      expect(new Headers(init?.headers).get('range')).toBe('bytes=4096-4098');
      return new Response(suffix, { status: 206, headers: { 'content-range': 'bytes 4096-4098/4099' } });
    }
    const response = await f.fetcher(url);
    if (!url.startsWith(githubIndex + '?')) return response;
    const releases = await response.json();
    releases[0].assets.push(...[delta, olderDelta].map(({ url, size }) => ({ name: url, size, state: 'uploaded' })));
    return Response.json(releases);
  });
  await f.driver.checkForUpdates();
  await writeFile(path.join(path.dirname(f.archive), `VoxCue-${mocks.version}-arm64.zip`), base, { mode: 0o600 });
  await f.driver.dispose();

  mocks.fetch.mockClear();
  const restarted = f.create().driver;
  await restarted.checkForUpdates();
  const method = vi.fn();
  await restarted.downloadUpdate(undefined, method);
  expect(method).toHaveBeenCalledExactlyOnceWith('delta');
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([f.asset('github', olderDelta.url), f.asset('github')]);
  expect(await readFile(f.archive)).toEqual(f.bytes);
});

it.each([false, true])('uses a relocated ZIP for delta and retries collection after permissions are restored (mirror: %s)', async (mirror) => {
  const first = setup(Buffer.alloc(4096, 23), '1.5.1');
  await first.driver.checkForUpdates();
  await writeFile(first.archive, 'preserve original');
  await first.driver.downloadUpdate();
  await first.driver.dispose();
  const persisted = JSON.parse(await readFile(first.stateFile, 'utf8'));
  const base = path.join(path.dirname(first.archive), persisted.completed.archiveSlot + '-' + first.update.url);
  expect(await readFile(base)).toEqual(first.bytes);

  mocks.version = first.update.version;
  const next = setup(Buffer.concat([first.bytes, Buffer.from('end')]), '1.5.2', first.pair);
  const plan = Buffer.from(JSON.stringify([[0, 0, first.bytes.length]]));
  const delta = {
    base: { version: first.update.version, size: first.bytes.length, sha512: first.update.sha512 },
    url: next.update.url + '.delta.json', size: plan.length, sha512: createHash('sha512').update(plan).digest('base64'),
  };
  Object.assign(next.metadata.files[0], { delta: { ...delta,
    signature: sign(null, macDeltaPayload(next.update, delta), first.pair.privateKey).toString('base64') } });
  const requests: string[] = [];
  mocks.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('.delta.json')) { requests.push('plan'); return new Response(plan); }
    if (url.endsWith('.zip')) {
      const range = new Headers(init?.headers).get('range');
      requests.push(url + (range ? ' ' + range : ''));
      if (mirror) {
        if (url === next.asset('github')) return new Response(null, { status: 503 });
        return next.fetcher(url);
      }
      return new Response('end', { status: 206, headers: { 'content-range': 'bytes 4096-4098/4099' } });
    }
    const response = await next.fetcher(url);
    if (!url.startsWith('https://api.github.com/')) return response;
    const releases = await response.json();
    releases[0].assets.push({ name: delta.url, size: delta.size, state: 'uploaded' });
    return Response.json(releases);
  });
  const second = first.create().driver;
  await second.checkForUpdates(true);
  const method = vi.fn();
  await second.downloadUpdate(undefined, method);
  expect(method.mock.calls.flat()).toEqual(mirror ? ['delta', 'full_fallback'] : ['delta']);
  expect(requests).toEqual([
    'plan', next.asset('github') + ' bytes=4096-4098',
    ...(mirror ? [next.asset('github'), next.asset('cnb')] : []),
  ]);
  const current = path.join(path.dirname(base), next.update.url);
  expect(await readFile(current)).toEqual(next.bytes);
  await second.dispose();

  mocks.version = next.update.version;
  const final = first.create().driver;
  await chmod(path.dirname(base), 0o500);
  try {
    await final.checkForUpdates();
    expect(await readFile(base)).toEqual(first.bytes);
  } finally { await chmod(path.dirname(base), 0o700); }
  await final.checkForUpdates();
  await expect(access(base)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(current)).toEqual(next.bytes);
  expect(await readFile(first.archive, 'utf8')).toBe('preserve original');
});
it.each(['changed', 'link', 'unknown-record', 'replacement-copy', 'missing-identity'] as const)(
  'preserves %s archive ownership anomalies',
  async (mode) => {
    const f = setup();
    await f.driver.checkForUpdates();
    await f.driver.downloadUpdate();
    await f.driver.dispose();
    if (mode === 'changed') await writeFile(f.archive, Buffer.alloc(f.bytes.length));
    else if (mode === 'link') {
      const fs = await import('node:fs/promises');
      await fs.rename(f.archive, f.archive + '.recovery');
      await symlink(f.archive + '.recovery', f.archive);
    } else if (mode === 'replacement-copy') {
      const { rename } = await import('node:fs/promises');
      await rename(f.archive, f.archive + '.original');
      await writeFile(f.archive, f.bytes);
      expect((await lstat(f.archive)).ino).not.toBe((await lstat(f.archive + '.original')).ino);
    } else if (mode === 'missing-identity') {
      const recordFile = path.join(f.cache, 'archive-ownership-v1.json');
      const record = JSON.parse(await readFile(recordFile, 'utf8'));
      delete record.items[0].fileIdentity;
      await writeFile(recordFile, JSON.stringify(record));
    } else
      await writeFile(path.join(f.cache, 'archive-ownership-v1.json'), '{"version":99,"items":[]}');
    mocks.version = '0.2.3';
    const next = f.create();
    await next.driver.checkForUpdates();
    expect(await lstat(f.archive)).toBeDefined();
    if (mode === 'link') expect((await lstat(f.archive)).isSymbolicLink()).toBe(true);
    if (mode === 'replacement-copy' || mode === 'missing-identity')
      expect(await readFile(f.archive)).toEqual(f.bytes);
  },
);
it.each(['active', 'new-consumer', 'cancelled', 'hardlink'] as const)(
  'retains a superseded authenticated archive while %s and keeps its ownership record',
  async (mode) => {
    const f = setup();
    await f.driver.checkForUpdates();
    await f.driver.downloadUpdate();
    await f.driver.dispose();
    const ownership = new MacArchiveOwnership(f.cache, f.publicKey);
    const cancellation = new AbortController();
    if (mode === 'hardlink') await link(f.archive, f.archive + '.protected-recovery');
    let probes = 0;
    const active = () => {
      probes++;
      if (mode === 'cancelled') cancellation.abort();
      return mode === 'active' || (mode === 'new-consumer' && probes > 1);
    };
    const work = ownership.collect('0.2.3', active, cancellation.signal);
    if (mode === 'cancelled') await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    else await work;
    expect(await readFile(f.archive)).toEqual(f.bytes);
    const record = JSON.parse(
      await readFile(path.join(f.cache, 'archive-ownership-v1.json'), 'utf8'),
    );
    expect(record.items).toHaveLength(1);
    if (mode === 'hardlink')
      expect(await readFile(f.archive + '.protected-recovery')).toEqual(f.bytes);
  },
);
