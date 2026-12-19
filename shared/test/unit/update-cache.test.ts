import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFile, link, mkdtemp, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { lstatSync, readFileSync } from 'node:fs';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import ts from 'typescript';
import { EventEmitter } from 'node:events';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  signedWindowsUpdate,
  validateSignedWindowsUpdate,
  windowsUpdatePayload,
} from '../../electron/backend/updates/windowsManifest';
import { AppUpdater, NsisUpdater } from 'electron-updater';
import { DownloadedUpdateHelper } from 'electron-updater/out/DownloadedUpdateHelper';
import { configurePlatformUpdates } from '../../../shared/electron/backend/updates/driver';
import {
  UpdateCache,
  platformUpdateInfo,
  updateInterval,
  type PlatformUpdateInfo,
} from '../../../shared/electron/backend/updates/cache';
import type { ReleaseFetch } from '../../../shared/electron/backend/updates/provider';
import { atomicFile } from '../../../shared/electron/backend/atomicFile';
import { UpdateService } from '../../../shared/electron/backend/updates/service';
import * as releaseModule from '../../../shared/electron/backend/updates/releases';
import * as providerModule from '../../../shared/electron/backend/updates/provider';
import * as windowsTransferModule from '../../electron/backend/updates/windowsTransfer';
import * as cacheModule from '../../../shared/electron/backend/updates/cache';
import * as updateContracts from '../../../shared/electron/contracts/updates';
import * as downloads from '../../electron/backend/downloads';
import * as transfer from '../../electron/backend/transfer';
const { regionLookup } = downloads;

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, lstatSync: vi.fn(fs.lstatSync) };
});
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});
vi.mock('../../../shared/electron/backend/atomicFile', async (original) => {
  const fs = await original<typeof import('../../../shared/electron/backend/atomicFile')>();
  return { atomicFile: vi.fn(fs.atomicFile) };
});

const payload = Buffer.from('owned synthetic installer');
const name = 'VoxCue-Setup-1.0.1-x64.exe';
const digest = createHash('sha512').update(payload).digest('base64');
const metadata = { version: '1.0.1', files: [{ url: name, size: payload.length, sha512: digest }] };
const info = platformUpdateInfo(
  {
    version: '1.0.1',
    tag: 'windows-v1.0.1',
    manifest: 'latest.yml',
    publishedAt: 1_700_000_000_000,
    binary: { name, size: payload.length },
  },
  metadata,
);
const release = [
  {
    draft: false,
    prerelease: false,
    tag_name: info.selectedRelease.tag,
    published_at: info.releaseDate,
    assets: [
      { name: 'latest.yml', size: 100, state: 'uploaded' },
      { name, size: payload.length, state: 'uploaded' },
      { name: name + '.blockmap', size: 1, state: 'uploaded' },
    ],
  },
];
const logger = { info() {}, warn() {}, error() {} };
let root: string;
let now: number;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'voxcue-update-cache-'));
  now = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (
    path.dirname(path.resolve(root)) !== path.resolve(tmpdir()) ||
    !path.basename(root).startsWith('voxcue-update-cache-')
  )
    throw Error('Unsafe fixture cleanup');
  await rm(root, { recursive: true, force: true });
});
const cacheDirectory = () => path.join(root, 'state');
const state = async () =>
  JSON.parse(await readFile(path.join(cacheDirectory(), 'release-cache.json'), 'utf8'));

class NativeFixture extends EventEmitter {
  currentVersion = { version: '1.0.0' };
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowDowngrade = false;
  allowPrerelease = false;
  logger: unknown = null;
  _logger = logger;
  helper = new DownloadedUpdateHelper(path.join(root, 'stock'));
  provider: any;
  info!: PlatformUpdateInfo;
  hold = false;
  started!: () => void;
  signature: string | null = null;
  verified = vi.fn(async () => this.signature);
  installerRestored = false;
  httpExecutor = {
    download: vi.fn(async () => {
      throw Error('Unexpected network');
    }),
    downloadToBuffer: vi.fn(async () => {
      throw Error('Unexpected network');
    }),
  };
  task = vi.fn(async (destination: string) => {
    await writeFile(destination, payload);
  });
  quitAndInstall = vi.fn();
  executeDownload = (AppUpdater.prototype as any).executeDownload;
  setFeedURL(options: any) {
    this.provider = new options.updateProvider({}, this, {
      platform: 'win32',
      executor: {},
      isUseMultipleRangeRequest: false,
    });
  }
  async checkForUpdates() {
    this.info = await this.provider.getLatestVersion();
    const newer = releaseModule.compareVersions(this.info.version, this.currentVersion.version) > 0;
    this.emit(newer ? 'update-available' : 'update-not-available', this.info);
    return { cancellationToken: { cancel() {} } };
  }
  getOrCreateDownloadHelper() {
    return Promise.resolve(this.helper);
  }
  get installerPath() {
    return this.helper.file;
  }
  verifySignature(file: string) {
    return this.verified(file);
  }
  async downloadUpdate(token: any) {
    // Exercise the installed stock helper and executeDownload cache-hit path,
    // with an owned synthetic payload replacing only the native network task.
    return this.executeDownload({
      fileExtension: 'exe',
      fileInfo: this.provider.resolveFiles(this.info)[0],
      downloadUpdateOptions: {
        cancellationToken: token,
        updateInfoAndProvider: { info: this.info, provider: this.provider },
      },
      task: this.hold ? async (destination: string) => {
        await writeFile(destination, 'partial');
        this.started();
        return new Promise<never>((_, reject) =>
          token.onCancel(() => reject(Error('Stock cancelled'))),
        );
      } : this.task,
      done: async (event: unknown) => {
        this.installerRestored = true;
        this.emit('update-downloaded', event);
      },
    });
  }
}
function setup(
  fetcher?: ReleaseFetch,
  options: Parameters<typeof configurePlatformUpdates>[3] = {},
) {
  const updater = new NativeFixture();
  const requests = vi.fn<ReleaseFetch>(
    fetcher ??
      (async (input) =>
        new Response(
          JSON.stringify(new URL(String(input)).hostname === 'api.github.com' ? release : metadata),
        )),
  );
  const driver = configurePlatformUpdates(
    updater as unknown as AppUpdater,
    'windows-x64',
    (input, init) => String(input) === regionLookup
      ? Promise.resolve(new Response('loc=GB\n')) : requests(input, init),
    { cacheDirectory: cacheDirectory(), ...options },
  );
  return { updater, requests, driver };
}
async function writeComplete(updater: NativeFixture, bytes = payload) {
  const pending = updater.helper.cacheDirForPendingUpdate;
  await mkdir(pending, { recursive: true });
  await writeFile(path.join(pending, name), bytes);
  await writeFile(
    path.join(pending, 'update-info.json'),
    JSON.stringify({ fileName: name, sha512: digest, isAdminRightsRequired: false }),
  );
}

describe('persistent release check policy', () => {
  it('writes the attempt before one remote lookup, coalesces, survives restart/rollback, and permits hourly/forced checks', async () => {
    const first = new UpdateCache(cacheDirectory(), 'windows-x64');
    const load = vi.fn(async () => {
      expect((await state()).attemptedAt).toBe(now);
      return info;
    });
    await Promise.all([first.latest(false, load), first.latest(false, load)]);
    expect(load).toHaveBeenCalledTimes(1);
    const checkedAt = first.lastCheckedAt();
    now += 1000;
    const restarted = new UpdateCache(cacheDirectory(), 'windows-x64');
    await restarted.latest(false, load);
    expect(restarted.lastCheckedAt()).toBe(checkedAt);
    now -= 2000;
    await restarted.latest(false, load);
    expect(load).toHaveBeenCalledTimes(1);
    now += updateInterval + 2000;
    await restarted.latest(false, load);
    expect(load).toHaveBeenCalledTimes(2);
    await restarted.latest(true, load);
    expect(load).toHaveBeenCalledTimes(3);
  });
  it('persists failed attempts, retains a valid older result/time, and does not fetch again on restart', async () => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    const failure = vi.fn(async () => {
      throw Error('offline');
    });
    await expect(cache.latest(false, failure)).rejects.toThrow('offline');
    await expect(
      new UpdateCache(cacheDirectory(), 'windows-x64').latest(false, failure),
    ).rejects.toThrow('hourly');
    expect(failure).toHaveBeenCalledTimes(1);
    await cache.latest(true, async () => info);
    const checked = cache.lastCheckedAt();
    now += updateInterval;
    await expect(cache.latest(false, failure)).rejects.toThrow();
    const restarted = new UpdateCache(cacheDirectory(), 'windows-x64');
    await expect(restarted.latest(false, failure)).rejects.toThrow('hourly');
    expect(restarted.info()).toEqual(info);
    expect(restarted.lastCheckedAt()).toBe(checked);
  });
  it('publishes a successful result only after its durable write and replays a failed result write until force can retry', async () => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await cache.latest(false, async () => info);
    const checkedAt = cache.lastCheckedAt();
    now += updateInterval;
    const binary = 'VoxCue-Setup-1.0.2-x64.exe';
    const next = platformUpdateInfo(
      {
        ...info.selectedRelease,
        version: '1.0.2',
        tag: 'windows-v1.0.2',
        binary: { ...info.selectedRelease.binary, name: binary },
      },
      { version: '1.0.2', files: [{ ...info.files[0], url: binary }] },
    );
    const fs = await vi.importActual<typeof import('../../../shared/electron/backend/atomicFile')>(
      '../../../shared/electron/backend/atomicFile',
    );
    vi.mocked(atomicFile)
      .mockImplementationOnce(fs.atomicFile)
      .mockImplementationOnce(async (_, value) => {
        expect(JSON.parse(String(value)).attemptSucceeded).toBe(true);
        expect(cache.info()).toEqual(info);
        expect(cache.lastCheckedAt()).toBe(checkedAt);
        throw Error('Result durable write failed');
      });
    const load = vi.fn(async () => next);
    try {
      await expect(cache.latest(false, load)).rejects.toThrow('Result durable write failed');
      expect(cache.info()).toEqual(info);
      expect(cache.lastCheckedAt()).toBe(checkedAt);
      expect(await state()).toMatchObject({
        attemptedAt: now,
        attemptSucceeded: false,
        checkedAt,
        info,
      });
      await expect(cache.latest(false, load)).rejects.toThrow('hourly');
      const restarted = new UpdateCache(cacheDirectory(), 'windows-x64');
      await expect(restarted.latest(false, load)).rejects.toThrow('hourly');
      expect(restarted.lastCheckedAt()).toBe(checkedAt);
      expect(load).toHaveBeenCalledOnce();
      now += 1000;
      await expect(cache.latest(true, load)).resolves.toEqual(next);
      expect(cache.lastCheckedAt()).toBe(now);
      expect(await state()).toMatchObject({ attemptSucceeded: true, checkedAt: now, info: next });
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.mocked(atomicFile).mockReset().mockImplementation(fs.atomicFile);
    }
  });
  it('revalidates platform envelopes and preserves completed metadata across restart', async () => {
    const signed = { ...info, envelope: 'authenticated fixture' };
    const validate = vi.fn((value: unknown) => {
      if ((value as typeof signed).envelope !== signed.envelope)
        throw Error('Untrusted platform envelope');
      return { ...info, envelope: signed.envelope };
    });
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64', validate);
    await cache.latest(false, async () => signed);
    await cache.beginDownload(signed);
    await cache.completeDownload(signed);
    expect((await state()).download).toBeUndefined();
    expect(new UpdateCache(cacheDirectory(), 'windows-x64', validate).completed()).toEqual(signed);
    const value = await state();
    value.completed.envelope = 'tampered';
    await writeFile(cache.file, JSON.stringify(value));
    const load = vi.fn(async () => signed);
    await expect(
      new UpdateCache(cacheDirectory(), 'windows-x64', validate).latest(true, load),
    ).rejects.toThrow('cache');
    expect(load).not.toHaveBeenCalled();
  });
  it('fails safely without remote I/O on damaged/wrong-platform state or a failed attempt write', async () => {
    await mkdir(cacheDirectory(), { recursive: true });
    const load = vi.fn(async () => info);
    await writeFile(path.join(cacheDirectory(), 'release-cache.json'), '{broken');
    const corrupt = new UpdateCache(cacheDirectory(), 'windows-x64');
    await expect(corrupt.latest(true, load)).rejects.toThrow('cache');
    const blocked = path.join(root, 'blocked');
    const cache = new UpdateCache(blocked, 'windows-x64');
    await writeFile(blocked, 'not a directory');
    await expect(cache.latest(false, load)).rejects.toThrow();
    const valid = new UpdateCache(path.join(root, 'valid'), 'windows-x64');
    await valid.latest(false, async () => info);
    const value = JSON.parse(await readFile(valid.file, 'utf8'));
    value.info.selectedRelease.binary.name = 'VoxCue-1.0.1-arm64.zip';
    await writeFile(valid.file, JSON.stringify(value));
    await expect(
      new UpdateCache(path.join(root, 'valid'), 'windows-x64').latest(false, load),
    ).rejects.toThrow('cache');
    expect(load).not.toHaveBeenCalled();
  });
  it('keeps a failed download journal write out of the live cache', async () => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await cache.latest(false, async () => info);
    vi.mocked(atomicFile).mockRejectedValueOnce(Error('disk full'));
    await expect(cache.beginDownload(info)).rejects.toThrow('disk full');
    expect(cache.journal()).toBeUndefined();
    expect(cache.automaticAllowed()).toBe(true);
    await cache.beginDownload(info);
    vi.mocked(atomicFile).mockRejectedValueOnce(Error('disk full'));
    await expect(cache.recordPartial('1/2/3')).rejects.toThrow('disk full');
    expect(cache.partialIdentity()).toBeUndefined();
    expect(cache.journal()).toEqual(info);
  });
  it.each(['standard', 'compact', 'retry', 'retire'])('keeps collecting at the journal size bound (%s)', async mode => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await cache.latest(false, async () => info);
    const initial = await state();
    const file = path.join(root, 'stock/pending', name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, payload);
    const stat = lstatSync(file, { bigint: true });
    initial.ownedInstallers = [{ info, identity: [stat.dev, stat.ino, stat.birthtimeNs].join('/') }];
    const prior = mode === 'compact' || mode === 'retire'
      ? { selectedRelease: info.selectedRelease, version: info.version, files: info.files } : info;
    for (let n = 1; ; n++) {
      initial.ownedInstallers.push({ info: prior, identity: '1/' + n + '/2', slot: n.toString(16).padStart(32, '0') });
      if (Buffer.byteLength(JSON.stringify(initial)) > 256 * 1024) break;
    }
    initial.ownedInstallers.pop();
    await writeFile(cache.file, JSON.stringify(initial));
    const restarted = new UpdateCache(cacheDirectory(), 'windows-x64');
    if (mode === 'retire') {
      await restarted.forgetInstallers(new Set(['1/1/2']));
      expect(restarted.ownedInstallers().length).toBe((await state()).ownedInstallers.length);
    }
    if (mode === 'retry') {
      const interrupted = new UpdateCache(cacheDirectory(), 'windows-x64');
      await interrupted.beginDownload(info);
      const page = (await (await import('node:fs/promises')).readdir(cacheDirectory())).find(n => n.startsWith('installers-'))!;
      const unknown = path.join(cacheDirectory(), page);
      await writeFile(unknown, 'replaced');
      await restarted.beginDownload(info);
      expect(await readFile(unknown, 'utf8')).toBe('replaced');
      await unlink(unknown);
    } else await restarted.beginDownload(info);
    await restarted.recordPartial('1/900/2', 'f'.repeat(32));
    await restarted.clearJournal(true);
    expect(lstatSync(cache.file).size).toBeLessThanOrEqual(256 * 1024);
    const f = setup();
    f.updater.currentVersion = { version: info.version };
    await f.driver.checkForUpdates(true);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await (await import('node:fs/promises')).readdir(cacheDirectory())).toEqual(['release-cache.json']);
    await f.driver.dispose?.();
  });
  it('retains all installer identities when a new transfer crosses 64 entries', async () => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await cache.latest(false, async () => info);
    const initial = await state();
    initial.ownedInstallers = Array.from({ length: 64 }, (_, i) => ({
      identity: '1/' + (i + 1) + '/3', slot: i.toString(16).padStart(32, '0'), info,
    }));
    await writeFile(cache.file, JSON.stringify(initial));
    const restarted = new UpdateCache(cacheDirectory(), 'windows-x64');
    await restarted.beginDownload(info);
    await restarted.recordPartial('1/65/3', 'f'.repeat(32));
    await restarted.clearJournal(true);
    const records = new UpdateCache(cacheDirectory(), 'windows-x64').ownedInstallers();
    expect(records).toHaveLength(65);
    expect(records.at(-1)?.identity).toBe('1/65/3');
  });
  it('isolates oversized ordinary journals without parsing them and ignores replacements', async () => {
    await mkdir(cacheDirectory());
    const file = path.join(cacheDirectory(), 'release-cache.json');
    const bytes = Buffer.alloc(256 * 1024 + 1, 65);
    await writeFile(file, bytes);
    const stale = new UpdateCache(cacheDirectory(), 'windows-x64');
    await rename(file, file + '.first');
    await writeFile(file, bytes);
    const load = vi.fn(async () => info);
    await expect(stale.latest(true, load)).rejects.toThrow('cache');
    expect(await readFile(file)).toEqual(bytes);
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await expect(cache.latest(true, load)).rejects.toThrow('cache');
    expect(load).not.toHaveBeenCalled();
    await expect(cache.latest(true, load)).resolves.toEqual(info);
    const recovery = (await (await import('node:fs/promises')).readdir(cacheDirectory())).find(name => name.endsWith('.recovery'));
    expect(await readFile(path.join(cacheDirectory(), recovery!))).toEqual(bytes);
  });
  it('preserves rejected metadata, then permits a separate checked retry', async () => {
    await mkdir(cacheDirectory());
    const file = path.join(cacheDirectory(), 'release-cache.json');
    await writeFile(file, '{broken');
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    const load = vi.fn(async () => info);
    await expect(cache.latest(false, load)).rejects.toThrow('cache');
    expect(load).not.toHaveBeenCalled();
    const [recovery] = await (await import('node:fs/promises')).readdir(cacheDirectory());
    expect(recovery).toMatch(/^release-cache\.json\..+\.recovery$/);
    expect(await readFile(path.join(cacheDirectory(), recovery), 'utf8')).toBe('{broken');
    await expect(cache.latest(true, load)).resolves.toEqual(info);
    expect(load).toHaveBeenCalledOnce();
    expect(new UpdateCache(cacheDirectory(), 'windows-x64').info()).toEqual(info);
  });
  it('refuses a linked cache directory without reading or replacing its target', async () => {
    const existing = new UpdateCache(cacheDirectory(), 'windows-x64');
    await existing.latest(false, async () => info);
    const before = await readFile(existing.file, 'utf8');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const stat = fs.lstatSync(cacheDirectory());
    // The managed runner cannot create native junctions. Model only lstat's
    // junction result; the owned valid cache and all writes remain real I/O.
    vi.mocked(lstatSync).mockImplementation((input) =>
      String(input) === cacheDirectory()
        ? Object.assign(Object.create(stat), { isSymbolicLink: () => true })
        : fs.lstatSync(input),
    );
    const load = vi.fn(async () => info);
    try {
      await expect(
        new UpdateCache(cacheDirectory(), 'windows-x64').latest(true, load),
      ).rejects.toThrow('cache');
      expect(load).not.toHaveBeenCalled();
      expect(await readFile(existing.file, 'utf8')).toBe(before);
    } finally {
      vi.mocked(lstatSync).mockImplementation(fs.lstatSync);
    }
  });
});

function channelDriver(windowsStore: boolean, updater: NativeFixture) {
  // Execute the actual adapter with an isolated process identity and loader. In
  // particular, the Store case must not even request electron-updater's singleton.
  const localRequire = createRequire(import.meta.url);
  const modules: Record<string, unknown> = {
    './releases': releaseModule,
    './provider': providerModule,
    './windowsTransfer': windowsTransferModule,
    './cache': cacheModule,
    '../downloads': downloads,
    '../transfer': transfer,
    '../../contracts/updates': updateContracts,
  };
  const load = vi.fn((name: string) =>
    name === 'electron-updater' ? { autoUpdater: updater } : (modules[name] ?? localRequire(name)),
  );
  const module = { exports: {} };
  const source = readFileSync(
    new URL('../../electron/backend/updates/driver.ts', import.meta.url),
    'utf8',
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  runInNewContext(compiled, {
    module,
    exports: module.exports,
    require: Object.assign(load, { resolve: localRequire.resolve }),
    process: { platform: 'win32', arch: 'x64', windowsStore, resourcesPath: root },
    AbortController,
    AbortSignal,
    Buffer,
    URL,
  });
  return {
    adapter: module.exports as typeof import('../../../shared/electron/backend/updates/driver'),
    load,
  };
}

describe('Windows update distribution channels', () => {
  it('Store refuses the NSIS updater and keeps check/download/install explicitly unavailable', async () => {
    await writeFile(path.join(root, 'app-update.yml'), 'synthetic installer feed');
    const updater = new NativeFixture();
    const { adapter, load } = channelDriver(true, updater);
    const driver = adapter.createUpdateDriver(true);
    expect(driver).toBeUndefined();
    expect(adapter.updateUnavailableReason(true)).toBe(updateContracts.storeUpdateMessage);
    const prepareInstall = vi.fn(async () => true);
    const emit = vi.fn();
    const service = new UpdateService({
      currentVersion: '1.0.0',
      driver,
      unavailableReason: adapter.updateUnavailableReason(true),
      prepareInstall,
      emit,
      isInterviewActive: () => false,
    });
    await service.start();
    for (const state of [
      await service.check(true),
      await service.download(),
      await service.install(),
    ])
      expect(state).toMatchObject({
        phase: 'unavailable',
        availableVersion: null,
        message: updateContracts.storeUpdateMessage,
      });
    expect(load.mock.calls.filter(([name]) => name === 'electron-updater')).toEqual([]);
    expect(prepareInstall).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    await service.dispose();
  });

  it('the installed NSIS channel still assembles its fixed-feed updater', async () => {
    await writeFile(path.join(root, 'app-update.yml'), 'synthetic installer feed');
    const updater = new NativeFixture();
    const { adapter, load } = channelDriver(false, updater);
    const driver = adapter.createUpdateDriver(true);
    expect(driver).toBeDefined();
    expect(load.mock.calls.filter(([name]) => name === 'electron-updater')).toEqual([
      ['electron-updater'],
    ]);
    expect(updater.provider).toBeDefined();
    expect(adapter.updateUnavailableReason(true)).not.toBe(updateContracts.storeUpdateMessage);
    await driver!.dispose?.();
  });
});

function signedFeed() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pinned = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
  function manifest(version = metadata.version, bytes = payload, minimumSystemVersion?: string) {
    const file = { url: name.replace(metadata.version, version), size: bytes.length,
      sha512: createHash('sha512').update(bytes).digest('base64') };
    const voxcueSignature = sign(null, windowsUpdatePayload({ version, ...file, minimumSystemVersion }), privateKey).toString('base64');
    return { version, minimumSystemVersion, files: [{ ...file, voxcueSignature }] };
  }
  return {
    signed: manifest(),
    manifest,
    options: {
      mapInfo: (candidate: releaseModule.ReleaseCandidate, value: unknown) =>
        signedWindowsUpdate(value, candidate, pinned),
      validate: (value: unknown, target: releaseModule.ReleaseTarget) =>
        validateSignedWindowsUpdate(value, target, pinned),
    },
  };
}

describe('signed Windows installer transfer', () => {
  it.each([
    ['10.0', true], ['10.0.22621.0', true], ['10.0.22621.1', false], ['10.0.22622', false],
    ['9.99', true], ['11', false],
  ] as const)('checks the signed minimum Windows version %s before caching', async (minimum, supported) => {
    vi.spyOn(os, 'release').mockReturnValue('10.0.22621');
    const { manifest, options } = signedFeed();
    const signed = manifest(metadata.version, payload, minimum);
    const { driver } = setup(async input =>
      Response.json(new URL(String(input)).hostname === 'api.github.com' ? release : signed), options);
    try {
      if (supported) {
        await driver.checkForUpdates();
        expect((await state()).info.minimumSystemVersion).toBe(minimum);
      } else {
        await expect(driver.checkForUpdates()).rejects.toThrow('newer Windows');
        expect((await state()).info).toBeUndefined();
      }
    } finally { await driver.dispose?.(); }
  });
  async function signedDownload(binary: (attempt: number, signal: AbortSignal) => Response | Promise<Response>) {
    const config = path.join(root, 'app-update.yml');
    await writeFile(config, 'updaterCacheDirName: stock\n');
    const updater = new NsisUpdater(null, {
      version: '1.0.0', name: 'VoxCue', isPackaged: true, appUpdateConfigPath: config,
      userDataPath: root, baseCachePath: root, whenReady: async () => {}, onQuit() {}, quit() {}, relaunch() {},
    });
    updater.autoDownload = updater.autoInstallOnAppQuit = false;
    const verifySignature = vi.fn(async (): Promise<string | null> => null);
    const map = vi.fn(async (_url: URL): Promise<Buffer> => { throw Error('No blockmap'); });
    const full = vi.fn(async () => { throw Error('Unexpected stock transport'); });
    Object.assign(updater, { verifySignature, httpExecutor: { download: full, downloadToBuffer: map } });
    const { signed, options } = signedFeed();
    const requests: [string, string | null][] = [];
    const regions = vi.fn().mockReturnValueOnce('GB').mockReturnValue('CN');
    const driver = configurePlatformUpdates(updater, 'windows-x64', async (input, init) => {
      const url = new URL(String(input));
      if (url.href === regionLookup) return new Response('loc=' + regions());
      if (url.hostname === 'api.github.com') return Response.json(release);
      if (url.pathname.endsWith('/latest.yml')) return Response.json(signed);
      if (!url.pathname.endsWith('/windows-v1.0.1/' + name)) throw Error('Unexpected installer');
      requests.push([url.hostname, new Headers(init?.headers).get('range')]);
      return binary(requests.length, init!.signal!);
    }, { ...options, cacheDirectory: cacheDirectory() });
    const downloaded = vi.fn();
    const progress = vi.fn();
    driver.on('update-downloaded', downloaded);
    driver.on('download-progress', progress);
    await driver.checkForUpdates();
    return { driver, updater, verifySignature, requests, regions, downloaded, progress, map };
  }

  const interrupted = () => new Response(payload.subarray(0, 6),
    { headers: { 'Content-Length': String(payload.length) } });
  const resume = 'bytes=6-' + (payload.length - 1);
  it('refreshes the NSIS blockmap source, then resumes a failed full fallback with the same release', async () => {
    const fixture = await signedDownload(attempt => attempt === 1 ? interrupted() :
      new Response(payload.subarray(6), { status: 206, headers: {
        'Content-Range': 'bytes 6-' + (payload.length - 1) + '/' + payload.length,
      } }));
    const baseline = path.join(root, 'stock/installer.exe');
    await mkdir(path.dirname(baseline), { recursive: true });
    await writeFile(baseline, 'keep');
    try {
      const methods = vi.fn();
      await fixture.driver.downloadUpdate(undefined, methods);
      expect(methods.mock.calls.flat()).toEqual(['delta', 'full_fallback']);
      expect(fixture.map.mock.calls.map(([url]) => url.href)).toEqual([
        downloads.downloadUrl('cnb', info.selectedRelease.tag, name + '.blockmap').href,
      ]);
      expect(fixture.requests).toEqual([['cnb.cool', null], ['github.com', resume]]);
      expect(await readFile(fixture.updater.installerPath!)).toEqual(payload);
      expect(await readFile(baseline, 'utf8')).toBe('keep');
      await fixture.driver.downloadUpdate(undefined, methods);
      expect(methods).toHaveBeenLastCalledWith('cached');
      expect(fixture.regions).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it.each([true, false])('refreshes egress and preserves NSIS validation after a cut (Range=%s)', async supported => {
    const fixture = await signedDownload(attempt => {
      if (attempt === 1) return interrupted();
      if (!supported) return new Response(payload);
      return new Response(payload.subarray(6), { status: 206, headers: {
        'Content-Range': 'bytes 6-' + (payload.length - 1) + '/' + payload.length,
        'Content-Length': String(payload.length - 6),
      } });
    });
    try {
      await fixture.driver.downloadUpdate();
      expect(fixture.requests).toEqual([
        ['cnb.cool', null], ['github.com', resume], ...(supported ? [] : [['github.com', null]]),
      ]);
      expect(fixture.regions).toHaveBeenCalledTimes(2);
      expect((await state()).notBefore).toBe(0);
      expect(fixture.verifySignature).toHaveBeenCalledTimes(2);
      expect(fixture.progress).toHaveBeenLastCalledWith(expect.objectContaining({ percent: 100 }));
      expect(fixture.downloaded).toHaveBeenCalledOnce();
      expect(await readFile(fixture.updater.installerPath!)).toEqual(payload);
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it.each([true, false])('requires a clean digest after corrupt bytes (healthy mirror=%s)', async healthy => {
    const fixture = await signedDownload(attempt =>
      new Response(attempt === 2 && healthy ? payload : Buffer.alloc(payload.length)));
    try {
      const transfer = fixture.driver.downloadUpdate();
      if (healthy) {
        await transfer;
        expect(await readFile(fixture.updater.installerPath!)).toEqual(payload);
      } else {
        await expect(transfer).rejects.toMatchObject({ code: 'ERR_CHECKSUM_MISMATCH' });
        expect(fixture.verifySignature).not.toHaveBeenCalled();
        expect(fixture.downloaded).not.toHaveBeenCalled();
      }
      expect(fixture.requests).toEqual([['cnb.cool', null], ['github.com', null]]);
      expect((await state()).download).toBeUndefined();
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it('does not repeat a full corrupt mirror response after a zero-byte primary failure', async () => {
    const fixture = await signedDownload(attempt => {
      if (attempt === 1) throw Error('Connection reset');
      return new Response(Buffer.alloc(payload.length));
    });
    try {
      await expect(fixture.driver.downloadUpdate()).rejects.toMatchObject({ code: 'ERR_CHECKSUM_MISMATCH' });
      expect(fixture.requests).toEqual([['cnb.cool', null], ['github.com', null]]);
      expect(fixture.downloaded).not.toHaveBeenCalled();
      expect(fixture.verifySignature).not.toHaveBeenCalled();
      expect((await state()).download).toBeUndefined();
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it('can replace a corrupt primary prefix with one clean full mirror transfer', async () => {
    const fixture = await signedDownload(attempt => {
      if (attempt === 1) return new Response(Buffer.alloc(6), { headers: { 'Content-Length': String(payload.length) } });
      if (attempt === 2) return new Response(payload.subarray(6), { status: 206,
        headers: { 'Content-Range': 'bytes 6-' + (payload.length - 1) + '/' + payload.length } });
      return new Response(payload);
    });
    try {
      await fixture.driver.downloadUpdate();
      expect(fixture.requests).toEqual([['cnb.cool', null], ['github.com', resume], ['github.com', null]]);
      expect(await readFile(fixture.updater.installerPath!)).toEqual(payload);
      expect(fixture.downloaded).toHaveBeenCalledOnce();
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it('does not retry or publish an installer refused by NSIS signature verification', async () => {
    const fixture = await signedDownload(() => new Response(payload));
    fixture.verifySignature.mockResolvedValueOnce('Untrusted');
    try {
      await expect(fixture.driver.downloadUpdate()).rejects.toMatchObject({ code: 'ERR_UPDATER_INVALID_SIGNATURE' });
      expect(fixture.requests).toEqual([['cnb.cool', null]]);
      expect(fixture.downloaded).not.toHaveBeenCalled();
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it('refuses to truncate a partial linked between the NSIS delta and full download', async () => {
    const fixture = await signedDownload(() => new Response(payload));
    const pending = path.join(root, 'stock/pending');
    const alias = path.join(root, 'protected');
    await mkdir(path.dirname(pending), { recursive: true });
    await writeFile(path.join(root, 'stock/installer.exe'), 'baseline');
    fixture.map.mockImplementationOnce(async () => {
      const temporary = (await readdir(pending)).find(entry => entry.startsWith('temp-voxcue-'));
      if (!temporary) throw Error('No owned temporary installer');
      await link(path.join(pending, temporary), alias);
      await writeFile(alias, 'keep');
      throw Error('No blockmap');
    });
    try {
      await expect(fixture.driver.downloadUpdate()).rejects.toThrow('Windows installer partial changed');
      expect(await readFile(alias, 'utf8')).toBe('keep');
      expect(fixture.requests).toEqual([]);
      expect(fixture.downloaded).not.toHaveBeenCalled();
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it('cancels a pending mirror range before retiring the partial installer', async () => {
    const controller = new AbortController();
    const fixture = await signedDownload((attempt, signal) => {
      if (attempt === 1) return interrupted();
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        controller.abort();
      });
    });
    try {
      await expect(fixture.driver.downloadUpdate(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(fixture.requests).toEqual([['cnb.cool', null], ['github.com', resume]]);
      expect(fixture.downloaded).not.toHaveBeenCalled();
      expect((await state()).download).toBeUndefined();
      expect((await state()).notBefore).toBe(now + updateInterval);
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it.each([
    { cause: 'Chromium connection timeout', failure: Error('net::ERR_CONNECTION_TIMED_OUT'), cooldown: true },
    { cause: 'Chromium timeout', failure: Error('net::ERR_TIMED_OUT'), cooldown: true },
    { cause: 'socket timeout', failure: Error('fetch failed', { cause: { code: 'ETIMEDOUT' } }), cooldown: true },
    { cause: 'fetch timeout', failure: new DOMException('deadline', 'TimeoutError'), cooldown: true },
    { cause: 'connection reset', failure: Error('net::ERR_CONNECTION_RESET'), cooldown: false },
    { cause: 'mirror success after timeout', failure: undefined, cooldown: false },
  ])('applies cooldown only for a terminal transfer timeout ($cause)', async ({ failure, cooldown }) => {
    const fixture = await signedDownload(attempt => {
      if (attempt === 2 && !failure) return new Response(payload);
      throw failure ?? Error('net::ERR_TIMED_OUT');
    });
    try {
      const result = fixture.driver.downloadUpdate();
      if (failure) await expect(result).rejects.toMatchObject({ cause: failure });
      else await result;
      expect(fixture.requests).toEqual([['cnb.cool', null], ['github.com', null]]);
      expect(fixture.downloaded).toHaveBeenCalledTimes(failure ? 0 : 1);
      expect((await state()).download).toBeUndefined();
      expect((await state()).notBefore).toBe(cooldown ? now + updateInterval : 0);
    } finally {
      await fixture.driver.dispose?.();
    }
  });
  it.each(['connect timeout', 'read timeout', 'cancel backoff'])(
    'persists cooldown and retires only the owned partial after %s', async stage => {
      const controller = new AbortController();
      const fixture = await signedDownload((attempt, signal) => {
        // A rejected digest forces a clean, final transfer on the mirror.
        if (attempt === 1) return stage === 'cancel backoff' ? interrupted() : new Response(Buffer.alloc(payload.length));
        if (stage === 'cancel backoff') return new Response(null, { status: 503 });
        if (stage === 'connect timeout') return new Promise<Response>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        return new Response(new ReadableStream({ start(stream) { stream.enqueue(payload.subarray(0, 6)); } }));
      });
      const pending = path.join(root, 'stock/pending');
      await mkdir(pending, { recursive: true });
      await writeFile(path.join(pending, 'keep'), 'unrelated');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const result = fixture.driver.downloadUpdate(controller.signal).catch(error => error);
        await vi.waitFor(async () => {
          expect(fixture.requests).toHaveLength(2);
          expect(vi.getTimerCount()).toBe(1);
          const temporary = 'temp-voxcue-' + (await state()).partial.slot + '-' + name;
          expect(await readFile(path.join(pending, temporary))).toEqual(
            stage === 'connect timeout' ? Buffer.alloc(0) : payload.subarray(0, 6));
        });
        if (stage === 'cancel backoff') controller.abort();
        else await vi.advanceTimersByTimeAsync(stage === 'connect timeout' ? 30_000 : 120_000);
        expect(await result).toMatchObject({ name: stage === 'cancel backoff' ? 'AbortError' : 'TimeoutError' });
        expect(fixture.downloaded).not.toHaveBeenCalled();
        expect(fixture.requests).toHaveLength(2);
        expect(await readdir(pending)).toEqual(['keep']);
        expect((await state()).download).toBeUndefined();
        expect((await state()).notBefore).toBe(now + updateInterval);
        const restarted = new UpdateCache(cacheDirectory(), 'windows-x64');
        now += updateInterval - 1;
        expect(restarted.automaticAllowed()).toBe(false);
        now++;
        expect(restarted.automaticAllowed()).toBe(true);
      } finally {
        vi.useRealTimers();
        await fixture.driver.dispose?.();
      }
    });
});

describe('Windows stock pending cache ownership', () => {
  describe.each(['online', 'offline'])('local installer verification after %s approval', connection => {
    it.each([
      ['unchanged', 'none'],
      ['before save', 'damage'], ['before save', 'identical copy'], ['before save', 'bad signature'],
      ['during save', 'damage'], ['during save', 'identical copy'], ['during save', 'bad signature'],
    ])('checks the selected EXE %s (%s)', async (stage, change) => {
      const { signed, options } = signedFeed();
      let offline = false;
      const { updater, requests, driver } = setup(async input => {
        if (offline) throw Error('net::ERR_INTERNET_DISCONNECTED');
        return Response.json(new URL(String(input)).hostname === 'api.github.com' ? release : signed);
      }, options);
      const modify = async () => {
        const file = updater.installerPath!;
        if (change === 'damage') await writeFile(file, Buffer.alloc(payload.length));
        if (change === 'identical copy') {
          await rename(file, file + '.original');
          await writeFile(file, payload);
        }
        if (change === 'bad signature') updater.signature = 'rejected';
      };
      const prepareInstall = vi.fn(async () => {
        if (stage === 'during save') await modify();
        return true;
      });
      const service = new UpdateService({
        driver, currentVersion: '1.0.0', autoDownload: false,
        isInterviewActive: () => false, prepareInstall, emit() {},
      });
      try {
        await service.start();
        expect((await service.download()).phase).toBe('downloaded');
        offline = connection === 'offline';
        if (stage === 'before save') await modify();
        updater.verified.mockClear();
        requests.mockClear();
        const result = await service.install();
        expect(requests).toHaveBeenCalledTimes(2);
        expect(prepareInstall).toHaveBeenCalledTimes(stage === 'before save' ? 0 : 1);
        if (stage === 'unchanged') {
          expect(updater.verified).toHaveBeenCalledTimes(2);
          expect(updater.quitAndInstall).toHaveBeenCalledOnce();
        } else {
          expect(result).toMatchObject({ phase: 'available', progress: null, availableVersion: metadata.version });
          expect(updater.quitAndInstall).not.toHaveBeenCalled();
        }
      } finally {
        await service.dispose();
      }
    });
  });
  it.each(['same', 'damaged', 'replaced', 'newer', 'withdrawn'])(
    'requires a trusted new check after failed install verification (%s)', async outcome => {
      const { signed, manifest, options } = signedFeed();
      const prepareInstall = vi.fn(async () => true);
      let offer = signed;
      let offline = false;
      const launch = () => {
        const fixture = setup(async input => {
          if (offline) throw Error('net::ERR_INTERNET_DISCONNECTED');
          if (new URL(String(input)).hostname === 'api.github.com')
            return new Response(JSON.stringify(release).replaceAll(metadata.version, offer.version));
          return Response.json(offer);
        }, options);
        const service = new UpdateService({
          driver: fixture.driver, currentVersion: '1.0.0', autoDownload: false,
          isInterviewActive: () => false, prepareInstall, emit() {},
        });
        return { ...fixture, service };
      };
      const { service, updater, requests } = launch();
      await writeComplete(updater);
      const file = path.join(updater.helper.cacheDirForPendingUpdate, name);
      const blocked = { phase: 'error', availableVersion: null, progress: null };
      try {
        await service.start();
        expect(service.state().phase).toBe('downloaded');
        // Both sources report the existing version with a forged manifest signature.
        offer = { ...signed, files: [{ ...signed.files[0], voxcueSignature: Buffer.alloc(64).toString('base64') }] };
        expect(await service.install()).toMatchObject({
          ...blocked, error: '安装前检查更新失败，请重新检查更新。',
        });
        offline = true;
        requests.mockClear();
        expect(await service.check()).toMatchObject(blocked);
        expect(requests).toHaveBeenCalledTimes(2);
        expect(await service.install()).toMatchObject(blocked);
        expect(await readFile(file)).toEqual(payload);
        offline = false;
        const version = outcome === 'newer' ? '1.0.2' : outcome === 'withdrawn' ? '1.0.0' : metadata.version;
        offer = manifest(version, outcome === 'replaced' ? Buffer.alloc(payload.length, 7) : payload);
        if (outcome === 'damaged') await writeFile(file, Buffer.alloc(payload.length));
        requests.mockClear();
        updater.verified.mockClear();
        expect(await service.check()).toMatchObject({
          phase: outcome === 'same' ? 'downloaded' : outcome === 'withdrawn' ? 'idle' : 'available',
          availableVersion: outcome === 'withdrawn' ? null : version, error: null,
        });
        expect(requests.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual(['api.github.com', 'github.com']);
        expect(updater.verified).toHaveBeenCalledTimes(outcome === 'same' ? 1 : 0);
        expect(updater.task).not.toHaveBeenCalled();
        expect(prepareInstall).not.toHaveBeenCalled();
        expect(updater.quitAndInstall).not.toHaveBeenCalled();
        if (outcome === 'damaged') {
          expect((await service.download()).phase).toBe('downloaded');
          expect(updater.task).toHaveBeenCalledOnce();
          expect(await readFile(updater.installerPath!)).toEqual(payload);
        }
      } finally {
        await service.dispose();
      }
      if (outcome === 'withdrawn' || outcome === 'replaced') {
        offline = true;
        const restart = launch();
        try {
          await restart.service.start();
          expect((await restart.service.install()).phase).toBe(outcome === 'withdrawn' ? 'idle' : 'available');
          expect(prepareInstall).not.toHaveBeenCalled();
          expect(restart.updater.quitAndInstall).not.toHaveBeenCalled();
        } finally {
          await restart.service.dispose();
        }
      }
    });
  it('authenticates signed feed and cached metadata, and refuses changed installers before install', async () => {
    const { signed, options } = signedFeed();
    const fetcher: ReleaseFetch = async input => {
      const host = new URL(String(input)).hostname;
      return Response.json(host === 'api.github.com' ? release : host === 'github.com' ? metadata : signed);
    };
    const first = setup(fetcher, options);
    await first.driver.checkForUpdates();
    expect(first.requests.mock.calls.map(([input]) => new URL(String(input)).hostname)).toEqual([
      'api.github.com', 'github.com', 'cnb.cool',
    ]);
    await writeComplete(first.updater);
    await first.driver.dispose?.();
    const restarted = setup(async () => {
      throw Error('offline');
    }, options);
    await restarted.driver.checkForUpdates();
    await expect(restarted.driver.restoreDownloadedUpdate?.()).resolves.toBe(true);
    await writeFile(path.join(root, 'stock/pending', name), Buffer.alloc(payload.length));
    await expect(restarted.driver.quitAndInstall()).rejects.toThrow('changed');
    expect(restarted.updater.quitAndInstall).not.toHaveBeenCalled();
    await writeComplete(restarted.updater);
    await expect(restarted.driver.restoreDownloadedUpdate?.()).resolves.toBe(true);
    vi.spyOn(restarted.updater.helper, 'file', 'get').mockReturnValueOnce(path.join(root, 'other.exe'));
    await expect(restarted.driver.quitAndInstall()).rejects.toThrow('changed');
    expect(restarted.updater.quitAndInstall).not.toHaveBeenCalled();
    await restarted.driver.quitAndInstall();
    expect(restarted.updater.quitAndInstall).toHaveBeenCalledOnce();
    await restarted.driver.dispose?.();
    const value = await state();
    value.info.voxcueSignature = Buffer.alloc(64).toString('base64');
    await writeFile(path.join(cacheDirectory(), 'release-cache.json'), JSON.stringify(value));
    const tampered = setup(fetcher, options);
    await expect(tampered.driver.checkForUpdates()).rejects.toThrow('cache');
    expect(tampered.requests).not.toHaveBeenCalled();
    await tampered.driver.dispose?.();
  });
  it('uses a newer complete installer after the hourly TTL even offline, while force still reaches the remote feed', async () => {
    const first = setup();
    await first.driver.checkForUpdates();
    await writeComplete(first.updater);
    await first.driver.dispose?.();
    const checkedAt = now;
    now += updateInterval + 1;
    const restarted = setup(async () => {
      throw Error('offline');
    });
    await restarted.driver.checkForUpdates();
    expect(restarted.requests).not.toHaveBeenCalled();
    expect(restarted.driver.lastCheckedAt?.()).toBe(checkedAt);
    await expect(restarted.driver.restoreDownloadedUpdate?.()).resolves.toBe(true);
    await expect(restarted.driver.checkForUpdates(true)).rejects.toThrow('offline');
    expect(restarted.requests).toHaveBeenCalledTimes(2);
    await restarted.driver.dispose?.();
  });
  it.each(['1.0.0', '1.0.2', 'offline'])('refreshes a restored stock offer without disturbing its installer (%s)', async version => {
    const first = setup();
    await first.driver.checkForUpdates();
    await writeComplete(first.updater);
    await first.driver.dispose?.();
    now += updateInterval;
    const restarted = setup(async input => {
      if (version === 'offline') throw Error('net::ERR_INTERNET_DISCONNECTED');
      const value = new URL(String(input)).hostname === 'api.github.com' ? release : metadata;
      return new Response(JSON.stringify(value).replaceAll('1.0.1', version));
    });
    const states: string[] = [];
    const service = new UpdateService({
      driver: restarted.driver, currentVersion: '1.0.0', autoDownload: false,
      isInterviewActive: () => false, prepareInstall: async () => true, emit: state => states.push(state.phase),
    });
    await service.start();
    expect(service.state().phase).toBe('downloaded');
    expect(restarted.requests).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(restarted.requests).toHaveBeenCalledTimes(2));
    if (version === 'offline') {
      expect(service.state()).toMatchObject({ phase: 'downloaded', availableVersion: '1.0.1', error: null });
      await service.install();
      expect(restarted.updater.quitAndInstall).toHaveBeenCalledOnce();
    } else if (version === '1.0.0') {
      await vi.waitFor(() => expect(service.state()).toMatchObject({ phase: 'idle', availableVersion: null }));
      await service.install();
      expect(restarted.updater.quitAndInstall).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(service.state()).toMatchObject({ phase: 'available', availableVersion: version }));
      expect((await service.download()).phase).toBe('downloaded');
      expect(restarted.updater.installerPath).toContain('VoxCue-Setup-1.0.2-x64.exe');
    }
    expect(states.slice(states.indexOf('downloaded'))).not.toContain('checking');
    expect(restarted.requests).toHaveBeenCalledTimes(version === 'offline' ? 4 : 2);
    await service.dispose();
  });
  it('does not let a complete cache of the installed version prevent the next hourly remote check', async () => {
    const first = setup();
    await first.driver.checkForUpdates();
    await writeComplete(first.updater);
    await first.driver.dispose?.();
    now += updateInterval;
    const installed = setup();
    installed.updater.currentVersion.version = '1.0.1';
    await installed.driver.checkForUpdates();
    expect(installed.requests).toHaveBeenCalledTimes(2);
    expect(installed.updater.verified).not.toHaveBeenCalled();
    await installed.driver.dispose?.();
  });
  it('restores a hash/signature-verified complete installer across restart through stock cache state, without download I/O', async () => {
    const first = setup();
    await first.driver.checkForUpdates();
    await writeComplete(first.updater);
    await first.driver.dispose?.();
    now += 1000;
    const restarted = setup();
    await restarted.driver.checkForUpdates();
    expect(restarted.requests).not.toHaveBeenCalled();
    expect(restarted.driver.lastCheckedAt?.()).toBe(now - 1000);
    expect(restarted.updater.verified).toHaveBeenCalledOnce();
    await expect(restarted.driver.restoreDownloadedUpdate?.()).resolves.toBe(true);
    expect(restarted.updater.verified).toHaveBeenCalledOnce();
    expect(restarted.updater.installerRestored).toBe(true);
    expect(restarted.updater.helper.file).toBe(path.join(root, 'stock', 'pending', name));
    expect(restarted.updater.task).not.toHaveBeenCalled();
    expect(restarted.updater.httpExecutor.download).not.toHaveBeenCalled();
    await restarted.driver.quitAndInstall();
    expect(restarted.updater.verified).toHaveBeenCalledTimes(2);
    expect(restarted.updater.quitAndInstall).toHaveBeenCalledOnce();
    await restarted.driver.dispose?.();
    expect(await readFile(path.join(root, 'stock', 'pending', name))).toEqual(payload);
  });
  it('rechecks the signer when the checked file has been replaced by a byte-identical copy', async () => {
    const first = setup();
    await first.driver.checkForUpdates();
    await writeComplete(first.updater);
    await first.driver.dispose?.();
    const next = setup();
    await next.driver.checkForUpdates();
    expect(next.updater.verified).toHaveBeenCalledOnce();
    const file = path.join(root, 'stock', 'pending', name);
    await rename(file, file + '.old');
    await writeFile(file, payload);
    next.updater.signature = 'rejected by the signature verifier';
    await expect(next.driver.restoreDownloadedUpdate?.()).rejects.toThrow('signature');
    expect(next.updater.verified).toHaveBeenCalledTimes(2);
    expect(next.updater.installerRestored).toBe(false);
    await next.driver.dispose?.();
  });
  it('does not restore missing/incomplete/tampered files or a failed signature, and never downloads during restore', async () => {
    const fixture = setup();
    await fixture.driver.checkForUpdates();
    expect(await fixture.driver.restoreDownloadedUpdate?.()).toBe(false);
    await writeComplete(fixture.updater, Buffer.alloc(payload.length));
    expect(await fixture.driver.restoreDownloadedUpdate?.()).toBe(false);
    await writeComplete(fixture.updater);
    fixture.updater.signature = 'wrong signer';
    await expect(fixture.driver.restoreDownloadedUpdate?.()).rejects.toThrow('signature');
    expect(fixture.updater.installerRestored).toBe(false);
    expect(fixture.updater.task).not.toHaveBeenCalled();
    expect(fixture.updater.httpExecutor.download).not.toHaveBeenCalled();
    await fixture.driver.dispose?.();
  });
  it('blocks stock network fallback if a verified cache disappears before state restoration', async () => {
    const fixture = setup();
    await fixture.driver.checkForUpdates();
    await writeComplete(fixture.updater);
    fixture.updater.verified.mockImplementation(async () => {
      await unlink(path.join(root, 'stock', 'pending', name));
      return null;
    });
    fixture.updater.task.mockImplementation(async () => {
      await fixture.updater.httpExecutor.download();
    });
    await expect(fixture.driver.restoreDownloadedUpdate?.()).rejects.toThrow(
      'Offline update cache changed',
    );
    expect(fixture.updater.httpExecutor.download).not.toHaveBeenCalled();
    expect(fixture.updater.installerRestored).toBe(false);
    await fixture.driver.dispose?.();
  });
  it('recovers a crashed partial journal, preserves unrelated files, and permits manual download/forced recovery during automatic cooldown', async () => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await cache.latest(false, async () => info);
    await cache.beginDownload(info);
    const pending = path.join(root, 'stock', 'pending');
    await mkdir(pending, { recursive: true });
    const temporary = path.join(pending, 'temp-' + name);
    await writeFile(temporary, 'partial', { flag: 'wx' });
    const owned = lstatSync(temporary, { bigint: true });
    await cache.recordPartial([owned.dev, owned.ino, owned.birthtimeNs].join('/'));
    await writeFile(path.join(pending, 'keep.txt'), 'unrelated');
    const restarted = setup();
    await restarted.driver.checkForUpdates();
    await expect(readFile(path.join(pending, 'temp-' + name))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await readFile(path.join(pending, 'keep.txt'), 'utf8')).toBe('unrelated');
    expect(restarted.driver.isAutomaticDownloadAllowed?.()).toBe(false);
    expect((await state()).notBefore).toBe(now + updateInterval);
    await restarted.driver.downloadUpdate();
    expect(await readFile(restarted.updater.installerPath!)).toEqual(payload);
    await restarted.driver.checkForUpdates(true);
    expect(restarted.requests).toHaveBeenCalledTimes(2);
    expect(restarted.driver.isAutomaticDownloadAllowed?.()).toBe(true);
    await restarted.driver.dispose?.();
  });
  it.each([false, true])('recovers from a same-name conflict, restores the signed cache, and preserves other files (replaced=%s)', async replaced => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await cache.latest(false, async () => info);
    const fresh = setup();
    const pending = fresh.updater.helper.cacheDirForPendingUpdate;
    await mkdir(pending, { recursive: true });
    const temporary = path.join(pending, 'temp-' + name);
    await writeFile(temporary, 'legacy file');
    await cache.beginDownload(info);
    if (replaced) {
      const owned = lstatSync(temporary, { bigint: true });
      await cache.recordPartial([owned.dev, owned.ino, owned.birthtimeNs].join('/'));
      await rename(temporary, temporary + '.old');
      await writeFile(temporary, 'replacement');
    }
    const preserved = [name, '0-temp-' + name, name + '.blockmap', 'older-version.exe'];
    for (const file of preserved) await writeFile(path.join(pending, file), file);
    await fresh.driver.checkForUpdates();
    await fresh.driver.downloadUpdate();
    const cached = fresh.updater.installerPath!;
    expect(path.basename(cached)).toMatch(/^voxcue-[a-f0-9]{32}-VoxCue-Setup-/);
    expect(await readFile(cached)).toEqual(payload);
    const method = vi.fn();
    await fresh.driver.downloadUpdate(undefined, method);
    expect(method.mock.calls).toEqual([['cached']]);
    await fresh.driver.dispose?.();
    const next = setup();
    await next.driver.checkForUpdates();
    await expect(next.driver.restoreDownloadedUpdate?.()).resolves.toBe(true);
    expect(next.requests).not.toHaveBeenCalled();
    await next.driver.quitAndInstall();
    expect(next.updater.verified).toHaveBeenCalledWith(cached);
    expect(next.updater.installerPath).toBe(cached);
    expect(await readFile(temporary, 'utf8')).toBe(replaced ? 'replacement' : 'legacy file');
    for (const file of preserved) expect(await readFile(path.join(pending, file), 'utf8')).toBe(file);
    await next.driver.dispose?.();
  });
  it.each(['pending/current.blockmap', 'current.blockmap', 'pending/update-info.json'])('refuses a linked stock working file %s', async slot => {
    const fresh = setup();
    await fresh.driver.checkForUpdates();
    const external = path.join(root, 'other-user-file');
    await writeFile(external, 'preserve');
    await mkdir(fresh.updater.helper.cacheDirForPendingUpdate, { recursive: true });
    await link(external, path.join(fresh.updater.helper.cacheDir, slot));
    await expect(fresh.driver.downloadUpdate()).rejects.toThrow('Unsafe native update working file');
    expect(fresh.updater.task).not.toHaveBeenCalled();
    expect(await readFile(external, 'utf8')).toBe('preserve');
    await fresh.driver.dispose?.();
  });
  it('rejects a native metadata path before stock resolves it', async () => {
    const fresh = setup();
    await fresh.driver.checkForUpdates();
    const pending = fresh.updater.helper.cacheDirForPendingUpdate;
    await mkdir(pending, { recursive: true });
    await writeFile(path.join(pending, 'update-info.json'),
      JSON.stringify({ fileName: '../unrelated.exe', sha512: digest }));
    const stock = vi.spyOn(fresh.updater.helper, 'validateDownloadedPath');
    await expect(fresh.driver.downloadUpdate()).rejects.toThrow('Unsafe native update cache filename');
    expect(stock).not.toHaveBeenCalled();
    expect(fresh.updater.task).not.toHaveBeenCalled();
  });
  it.each(['signature', 'ownership'])('waits for final %s verification before publishing and reuses the file on retry', async fault => {
    const { updater, driver } = setup();
    const reported = vi.fn();
    driver.on('update-downloaded', reported);
    await driver.checkForUpdates();
    if (fault === 'signature') updater.signature = 'unavailable';
    else vi.spyOn(UpdateCache.prototype, 'clearJournal')
      .mockRejectedValueOnce(Error('busy ownership journal')).mockRejectedValueOnce(Error('busy ownership journal'));
    await expect(driver.downloadUpdate()).rejects.toThrow();
    expect(reported).not.toHaveBeenCalled();
    const published = updater.installerPath!;
    updater.signature = null;
    const method = vi.fn();
    await driver.downloadUpdate(undefined, method);
    expect(updater.installerPath).toBe(published);
    expect(updater.task).toHaveBeenCalledTimes(1);
    expect(method.mock.calls).toEqual([['cached']]);
    expect(reported).toHaveBeenCalledOnce();
    expect((await state()).ownedInstallers).toHaveLength(1);
    await driver.dispose?.();
  });
  it.each([false, true])('reports a direct full transfer without a baseline (delta disabled=%s)', async disabled => {
    const config = path.join(root, 'app-update.yml');
    await writeFile(config, 'updaterCacheDirName: stock\n');
    const updater = new NsisUpdater(null, {
      version: '1.0.0', name: 'VoxCue', isPackaged: true, appUpdateConfigPath: config,
      userDataPath: root, baseCachePath: root, whenReady: async () => {}, onQuit() {}, quit() {}, relaunch() {},
    });
    updater.autoDownload = updater.autoInstallOnAppQuit = false;
    updater.disableDifferentialDownload = disabled;
    const getMap = vi.fn(async () => { throw Error('Unneeded blockmap'); });
    const full = vi.fn(async (_url: URL, destination: string) => writeFile(destination, payload));
    Object.assign(updater, { httpExecutor: { download: full, downloadToBuffer: getMap } });
    const driver = configurePlatformUpdates(updater, 'windows-x64', async input => {
      if (String(input) === regionLookup) return new Response('loc=GB\n');
      return new Response(JSON.stringify(new URL(String(input)).hostname === 'api.github.com' ? release : metadata));
    }, { cacheDirectory: cacheDirectory() });
    await driver.checkForUpdates();
    const method = vi.fn();
    await driver.downloadUpdate(undefined, method);
    expect(method.mock.calls).toEqual([['full']]);
    expect(getMap).not.toHaveBeenCalled();
    expect(full).toHaveBeenCalledOnce();
    await driver.dispose?.();
  });
  it.each([
    { country: 'GB', preferred: 'github.com', mirror: 'cnb.cool', outcome: 'downloaded' },
    { country: 'CN', preferred: 'cnb.cool', mirror: 'github.com', outcome: 'downloaded' },
    { country: 'GB', preferred: 'github.com', mirror: 'cnb.cool', outcome: 'error' },
    { country: 'GB', preferred: 'github.com', mirror: 'cnb.cool', outcome: 'cancelled' },
    { country: 'GB', preferred: 'github.com', mirror: 'cnb.cool', outcome: 'disk failure' },
  ])('keeps one update job on a failed $preferred transfer ($outcome)', async ({ country, preferred, mirror, outcome }) => {
    const config = path.join(root, 'app-update.yml');
    await writeFile(config, 'updaterCacheDirName: stock\n');
    const updater = new NsisUpdater(null, {
      version: '1.0.0', name: 'VoxCue', isPackaged: true, appUpdateConfigPath: config,
      userDataPath: root, baseCachePath: root, whenReady: async () => {}, onQuit() {}, quit() {}, relaunch() {},
    });
    const fetcher = vi.fn<ReleaseFetch>(async input => {
      const url = new URL(String(input));
      if (url.href === regionLookup) return new Response(`loc=${country}`);
      if (url.hostname === 'api.github.com') return Response.json(release);
      if (url.href === downloads.cnbReleaseIndex) return Response.json({ schemaVersion: 1, releases: release });
      return Response.json(metadata);
    });
    const driver = configurePlatformUpdates(updater, 'windows-x64', fetcher, { cacheDirectory: cacheDirectory() });
    const states: updateContracts.UpdateState[] = [];
    const service = new UpdateService({
      currentVersion: '1.0.0', autoDownload: false, driver,
      isInterviewActive: () => false, prepareInstall: async () => true, emit: state => states.push(state),
    });
    const full = vi.fn(async (url: URL, destination: string) => {
      if (url.hostname === preferred) {
        await writeFile(destination, 'incomplete');
        updater.emit('download-progress', { percent: 25, total: payload.length, transferred: 5, delta: 5, bytesPerSecond: 5 });
        if (outcome === 'cancelled') void service.cancel();
        if (outcome === 'disk failure') throw Object.assign(Error('Disk full'), { code: 'ENOSPC' });
        throw Error('Connection lost');
      }
      expect(service.state()).toMatchObject({ phase: 'downloading', progress: 0, error: null });
      if (outcome === 'error') throw Error('Mirror offline');
      await writeFile(destination, payload);
    });
    const getMap = vi.fn(async () => { throw Error('Unneeded blockmap'); });
    Object.assign(updater, { httpExecutor: { download: full, downloadToBuffer: getMap } });
    try {
      await service.start();
      await service.download();
      const failed = outcome === 'error' || outcome === 'disk failure';
      const switched = outcome === 'downloaded' || outcome === 'error';
      expect(fetcher.mock.calls).toHaveLength(4);
      expect(fetcher.mock.calls.filter(([input]) => String(input) === regionLookup)).toHaveLength(2);
      expect(full.mock.calls.map(([url]) => url.hostname)).toEqual(switched ? [preferred, mirror] : [preferred]);
      expect(full.mock.calls.every(([url]) => url.pathname.endsWith(`/windows-v1.0.1/${name}`))).toBe(true);
      expect(states.filter(state => state.phase === 'error')).toHaveLength(failed ? 1 : 0);
      expect(service.state()).toMatchObject({
        phase: failed ? 'error' : outcome === 'cancelled' ? 'available' : 'downloaded',
        availableVersion: '1.0.1',
        progress: outcome === 'downloaded' ? 100 : (failed ? (switched ? 0 : 25) : null),
      });
      expect((await state()).download).toBeUndefined();
      if (outcome === 'downloaded') expect(await readFile(updater.installerPath!)).toEqual(payload);
    } finally {
      await service.dispose();
    }
  });
  it.each(['missing', 'replaced'] as const)('offers a fresh download in the same session when the installer is %s', async condition => {
    const { updater, driver } = setup();
    const service = new UpdateService({
      currentVersion: '1.0.0', autoDownload: false, driver,
      isInterviewActive: () => false, prepareInstall: async () => true, emit() {},
    });
    try {
      await service.start();
      expect((await service.download()).phase).toBe('downloaded');
      const original = updater.installerPath!;
      if (condition === 'missing') await unlink(original);
      else await writeFile(original, Buffer.alloc(payload.length));

      expect(await service.install()).toMatchObject({ phase: 'available', progress: null });
      expect(updater.quitAndInstall).not.toHaveBeenCalled();
      expect((await service.download()).phase).toBe('downloaded');
      expect(updater.task).toHaveBeenCalledTimes(2);
      expect(await readFile(updater.installerPath!)).toEqual(payload);
      if (condition === 'replaced') {
        expect(updater.installerPath).not.toBe(original);
        expect(await readFile(original)).toEqual(Buffer.alloc(payload.length));
      }
      updater.quitAndInstall.mockImplementationOnce(() => { throw Error('Handoff declined'); });
      expect((await service.install()).phase).toBe('downloaded');
      await service.install();
      expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
    } finally {
      await service.dispose();
    }
  });
  it.each([true, false])('blocks a withdrawal during final installer verification before NSIS starts (events=%s)', async events => {
    const first = setup();
    await first.driver.checkForUpdates();
    await writeComplete(first.updater);
    await first.driver.dispose?.();
    now += updateInterval;
    const installEvents = new EventEmitter();
    const { updater, driver } = setup(undefined, events ? { installEvents } : {});
    const refresh = Promise.withResolvers<string>();
    vi.spyOn(driver, 'refreshDownloadedUpdate').mockReturnValue(refresh.promise);
    const verifying = Promise.withResolvers<void>();
    const quit = driver.quitAndInstall.bind(driver);
    const install = vi.spyOn(driver, 'quitAndInstall').mockImplementation((...args) => {
      verifying.resolve();
      return quit(...args);
    });
    const service = new UpdateService({
      currentVersion: '1.0.0', autoDownload: false, driver,
      isInterviewActive: () => false, prepareInstall: async () => true, emit() {},
    });
    try {
      await service.start();
      await new Promise<void>(resolve => setImmediate(resolve));
      const pending = service.install();
      await Promise.race([verifying.promise, pending]);
      expect(install).toHaveBeenCalledOnce();
      refresh.resolve('1.0.0');
      expect(await pending).toMatchObject({ phase: 'idle', availableVersion: null });
      expect(updater.quitAndInstall).not.toHaveBeenCalled();
      expect(installEvents.listenerCount('before-quit-for-update')).toBe(0);
    } finally {
      refresh.resolve('1.0.0');
      await service.dispose();
    }
  });
  it('accepts only the native quit event for the pending verified installation', async () => {
    const events = new EventEmitter();
    const { updater, driver } = setup(undefined, { installEvents: events });
    await driver.checkForUpdates();
    await driver.downloadUpdate();
    const handedOff = vi.fn();
    await expect(driver.quitAndInstall(false, true, handedOff)).rejects.toThrow('did not accept');
    events.emit('before-quit-for-update');
    expect(handedOff).not.toHaveBeenCalled();
    updater.quitAndInstall.mockImplementationOnce(() => {
      setImmediate(() => {
        events.emit('before-quit-for-update');
        events.emit('before-quit-for-update');
      });
    });
    const pending = driver.quitAndInstall(false, true, handedOff);
    expect(driver.quitAndInstall(false, true, handedOff)).toBe(pending);
    await pending;
    expect(handedOff).toHaveBeenCalledOnce();
    expect(events.listenerCount('before-quit-for-update')).toBe(0);
    await driver.dispose?.();
  });
  it.each(['github', 'cnb'] as const)('retires owned installers while NSIS replaces a stale blockmap and reuses its next %s baseline', async channel => {
    let installedVersion = '1.0.0';
    const pending = path.join(root, 'stock/pending');
    await mkdir(pending, { recursive: true });
    const baseline = path.join(root, 'stock/installer.exe');
    const cachedMap = path.join(root, 'stock/current.blockmap');
    const legacy = path.join(pending, 'VoxCue-Setup-0.9.9-x64.exe');
    const original = Buffer.from('original installer');
    const originalMap = Buffer.from('original blockmap');
    await writeFile(baseline, original);
    await writeFile(cachedMap, originalMap);
    await writeFile(legacy, 'keep');
    const config = path.join(root, 'app-update.yml');
    await writeFile(config, 'updaterCacheDirName: stock\n');
    const blockmap = gzipSync(JSON.stringify({ version: '2', files: [
      { name: 'file', offset: 0, sizes: [payload.length], checksums: [digest] },
    ] }));
    const releasePath = channel === 'cnb' ? '/voxcue-release/voxcue-release/-/releases' : '/NCPub/VoxCue-release/releases';
    const mapPath = (v: string) => `${releasePath}/download/windows-v${v}/VoxCue-Setup-${v}-x64.exe.blockmap`;
    let previous: string | undefined;
    for (const version of ['1.0.1', '1.0.2', '1.0.3']) {
      const updater = new NsisUpdater(null, {
        version: installedVersion, name: 'VoxCue', isPackaged: true, appUpdateConfigPath: config,
        userDataPath: root, baseCachePath: root, whenReady: async () => {}, onQuit() {}, quit() {}, relaunch() {},
      });
      updater.autoDownload = updater.autoInstallOnAppQuit = false;
      const full = vi.fn(async (_url: URL, destination: string) => writeFile(destination, payload));
      const getMap = vi.fn(async (_url: URL) => {
        if (version === '1.0.1') throw Error('Missing new blockmap');
        return blockmap;
      });
      Object.assign(updater, { httpExecutor: { download: full, downloadToBuffer: getMap } });
      const driver = configurePlatformUpdates(updater, 'windows-x64', async input => {
        if (String(input) === regionLookup) return new Response(channel === 'cnb' ? 'loc=CN\n' : 'loc=GB\n');
        const url = new URL(String(input));
        const source = url.pathname.endsWith('/releases.json') ? { schemaVersion: 1, releases: release } :
          url.hostname === 'api.github.com' ? release : metadata;
        return new Response(JSON.stringify(source).replaceAll('1.0.1', version));
      }, { cacheDirectory: cacheDirectory() });
      await driver.checkForUpdates(true);
      if (previous) await expect(readFile(previous)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(baseline)).toEqual(previous ? payload : original);
      if (version === '1.0.2') await expect(readFile(cachedMap)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(cachedMap)).toEqual(previous ? blockmap : originalMap);
      const method = vi.fn();
      await driver.downloadUpdate(undefined, method);
      const fallback = version === '1.0.1';
      expect(method.mock.calls.flat()).toEqual(fallback ? ['delta', 'full_fallback'] : ['delta']);
      expect(full).toHaveBeenCalledTimes(fallback ? 1 : 0);
      expect(getMap.mock.calls.map(([url]) => [url.hostname, url.pathname])).toEqual(
        (version === '1.0.2' ? [version, installedVersion] : [version]).map(v => [channel === 'cnb' ? 'cnb.cool' : 'github.com', mapPath(v)]),
      );
      if (fallback) await expect(readFile(cachedMap)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(cachedMap)).toEqual(blockmap);
      expect(await readFile(baseline)).toEqual(previous ? payload : original);
      previous = updater.installerPath!;
      expect(await readFile(previous)).toEqual(payload);
      expect((await state()).ownedInstallers).toHaveLength(1);
      await driver.dispose?.();
      // The installed NSIS executable supplies the next installer.exe. Only this
      // installation step changes the baseline in the otherwise headless fixture.
      await copyFile(previous, baseline);
      installedVersion = version;
    }
    expect(await readFile(baseline)).toEqual(payload);
    expect(await readFile(legacy, 'utf8')).toBe('keep');
  });
  it.each(['signed', 'changed', 'different-stock-entry'] as const)('checks evidence before collecting a %s historical installer', async mode => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pinned = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
    const signed = { ...info, voxcueSignature: sign(null,
      windowsUpdatePayload({ version: metadata.version, ...metadata.files[0] }), privateKey).toString('base64') };
    const validate = (value: unknown, target: releaseModule.ReleaseTarget) =>
      validateSignedWindowsUpdate(value, target, pinned);
    await new UpdateCache(cacheDirectory(), 'windows-x64', validate).latest(false, async () => signed);
    const f = setup(undefined, { validate });
    f.updater.currentVersion = { version: metadata.version };
    await writeComplete(f.updater, mode === 'changed' ? Buffer.alloc(payload.length) : payload);
    const pending = f.updater.helper.cacheDirForPendingUpdate;
    if (mode === 'different-stock-entry') await writeFile(path.join(pending, 'update-info.json'), '{}');
    await f.driver.checkForUpdates();
    const result = readFile(path.join(pending, name));
    if (mode === 'signed') await expect(result).rejects.toMatchObject({ code: 'ENOENT' });
    else expect(await result).toEqual(mode === 'changed' ? Buffer.alloc(payload.length) : payload);
    await f.driver.dispose?.();
  });
  it.each(['released', 'replaced', 'bad-signature'] as const)(
    'rechecks a busy legacy installer after the signed offer and Builder metadata change (%s)', async mode => {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const pinned = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
      const signFile = (version: string, url: string) => {
        const file = { ...metadata.files[0], url };
        return { ...file, voxcueSignature: sign(null, windowsUpdatePayload({ ...file, version }), privateKey).toString('base64') };
      };
      const validate = (value: unknown, target: releaseModule.ReleaseTarget) =>
        validateSignedWindowsUpdate(value, target, pinned);
      const legacy = { ...info, voxcueSignature: signFile(info.version, name).voxcueSignature };
      await new UpdateCache(cacheDirectory(), 'windows-x64', validate).latest(false, async () => legacy);
      const version = '1.0.2', next = name.replace('1.0.1', version);
      const remote = JSON.stringify(release).replaceAll('1.0.1', version);
      const fresh = setup(async input => new Response(new URL(String(input)).hostname === 'api.github.com'
        ? remote : JSON.stringify({ version, files: [signFile(version, next)] })), {
        validate, mapInfo: (candidate, manifest) => signedWindowsUpdate(manifest, candidate, pinned),
      });
      fresh.updater.currentVersion = { version: info.version };
      await writeComplete(fresh.updater);
      const pending = fresh.updater.helper.cacheDirForPendingUpdate;
      const file = path.join(pending, name);
      vi.mocked(unlink).mockRejectedValueOnce(Object.assign(Error('busy'), { code: 'EBUSY' }));
      await fresh.driver.checkForUpdates(true);
      await fresh.driver.dispose?.();
      expect((await state()).info.version).toBe(version);
      expect(await readFile(file)).toEqual(payload);
      await writeFile(path.join(pending, 'update-info.json'), JSON.stringify({ fileName: next, sha512: digest }));
      if (mode === 'replaced') {
        await rename(file, file + '.original');
        await writeFile(file, payload);
      }
      const retry = setup(undefined, { validate });
      retry.updater.currentVersion = { version: info.version };
      if (mode === 'bad-signature') retry.updater.signature = 'rejected';
      await retry.driver.checkForUpdates();
      if (mode === 'released') await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(file)).toEqual(payload);
      if (mode !== 'replaced') expect(retry.updater.verified).toHaveBeenCalledWith(file);
      expect((await state()).ownedInstallers).toHaveLength(mode === 'bad-signature' ? 1 : 0);
      await retry.driver.dispose?.();
    },
  );
  it('remembers a published installer after a crash before stock metadata was written', async () => {
    const first = setup();
    await first.driver.checkForUpdates();
    const journal = new UpdateCache(cacheDirectory(), 'windows-x64');
    await journal.beginDownload(info);
    const pending = path.join(root, 'stock/pending');
    await mkdir(pending, { recursive: true });
    const partial = path.join(pending, 'temp-' + name);
    await writeFile(partial, payload);
    const file = lstatSync(partial, { bigint: true });
    await journal.recordPartial([file.dev, file.ino, file.birthtimeNs].join('/'));
    const published = path.join(pending, name);
    await rename(partial, published);
    const next = setup();
    await next.driver.checkForUpdates(true);
    expect(await readFile(published)).toEqual(payload);
    expect((await state()).ownedInstallers).toHaveLength(1);
    const installed = setup();
    installed.updater.currentVersion = { version: '1.0.1' };
    await installed.driver.checkForUpdates(true);
    await expect(readFile(published)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const run of [first, next, installed]) await run.driver.dispose?.();
  });
  it('does not strand a stock temporary file when recording its identity fails', async () => {
    const f = setup();
    await f.driver.checkForUpdates();
    vi.spyOn(UpdateCache.prototype, 'recordPartial').mockRejectedValue(Error('disk full'));
    await expect(f.driver.downloadUpdate()).rejects.toThrow();
    expect((await (await import('node:fs/promises')).readdir(f.updater.helper.cacheDirForPendingUpdate))
      .filter(name => name.startsWith('temp-'))).toEqual([]);
    await f.driver.dispose?.();
  });
  it('isolates an invalid archived page from current installer collection', async () => {
    const first = setup();
    await first.driver.checkForUpdates();
    await first.driver.downloadUpdate();
    const file = first.updater.installerPath!;
    await first.driver.dispose?.();
    const damaged = JSON.stringify([{ identity: '1/2/3', info: { ...info, path: 'invalid', selectedRelease: {} } }]);
    const archive = path.join(cacheDirectory(), 'installers-' + createHash('sha256').update(damaged).digest('hex') + '-' + 'f'.repeat(32) + '.json');
    await writeFile(archive, damaged);
    const next = setup();
    next.updater.currentVersion = { version: '1.0.1' };
    await next.driver.checkForUpdates(true);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(archive, 'utf8')).toBe(damaged);
    await next.driver.dispose?.();
  });
  it('keeps ownership while the same pending installer has an extra link', async () => {
    const first = setup();
    await first.driver.checkForUpdates();
    await first.driver.downloadUpdate();
    const file = first.updater.installerPath!;
    await first.driver.dispose?.();
    await link(file, file + '.link');
    const next = setup();
    next.updater.currentVersion = { version: '1.0.1' };
    await next.driver.checkForUpdates(true);
    expect(await readFile(file)).toEqual(payload);
    expect((await state()).ownedInstallers).toHaveLength(1);
    await unlink(file + '.link');
    await next.driver.checkForUpdates(true);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await next.driver.dispose?.();
  });
  it.each(['busy file', 'byte-identical replacement', 'modified contents'] as const)(
    'preserves a %s during installed-file collection', async condition => {
      const first = setup();
      await first.driver.checkForUpdates();
      await first.driver.downloadUpdate();
      const file = first.updater.installerPath!;
      await first.driver.dispose?.();
      if (condition === 'busy file') {
        vi.mocked(unlink).mockRejectedValueOnce(Object.assign(Error('busy'), { code: 'EBUSY' }));
      } else if (condition === 'byte-identical replacement') {
        await rename(file, file + '.original');
        await writeFile(file, payload);
      } else await writeFile(file, Buffer.alloc(payload.length));
      const next = setup();
      next.updater.currentVersion = { version: '1.0.1' };
      await next.driver.checkForUpdates(true);
      expect(await readFile(file)).toEqual(condition === 'modified contents' ? Buffer.alloc(payload.length) : payload);
      if (condition === 'busy file') {
        expect((await state()).ownedInstallers).toHaveLength(1);
        await next.driver.checkForUpdates(true);
        await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      expect((await state()).ownedInstallers).toHaveLength(0);
      await next.driver.dispose?.();
    },
  );
  it.each(['journal', 'pending directory'] as const)('retries a temporarily busy %s without restarting or skipping recovery', async busy => {
    const saved = new UpdateCache(cacheDirectory(), 'windows-x64');
    await saved.latest(false, async () => info);
    await saved.beginDownload(info);
    const locked = Object.assign(Error('synthetic sharing violation'), { code: 'EBUSY' });
    if (busy === 'journal') {
      const occupied = () => { throw locked; };
      vi.mocked(lstatSync).mockImplementationOnce(occupied).mockImplementationOnce(occupied);
    }
    const fresh = setup();
    if (busy === 'pending directory')
      vi.spyOn(fresh.updater, 'getOrCreateDownloadHelper').mockRejectedValueOnce(locked);
    await expect(fresh.driver.checkForUpdates()).rejects.toThrow();
    expect((await state()).download).toBeDefined();
    await fresh.driver.checkForUpdates();
    expect((await state()).download).toBeUndefined();
    expect(fresh.requests).not.toHaveBeenCalled();
    await fresh.driver.dispose?.();
  });
  it('keeps an unfinished journal available in memory and on disk if its removal cannot be saved', async () => {
    const cache = new UpdateCache(cacheDirectory(), 'windows-x64');
    await cache.beginDownload(info);
    vi.mocked(atomicFile).mockRejectedValueOnce(Error('synthetic busy disk'));
    await expect(cache.clearJournal()).rejects.toThrow('busy disk');
    expect(cache.journal()).toEqual(info);
    expect((await state()).download).toEqual(info);
    await cache.clearJournal();
    expect(cache.journal()).toBeUndefined();
    expect((await state()).download).toBeUndefined();
  });
  describe.each(['egress lookup', 'mirror probe'])('download intent during %s', stage => {
    it.each(['cancel', 'exit', 'crash'])('survives %s and permits manual download and offline reuse', async action => {
      const fixture = setup();
      await fixture.driver.checkForUpdates();
      const started = Promise.withResolvers<void>();
      const hold = (signal: AbortSignal) => new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve();
      });
      if (stage === 'egress lookup')
        vi.spyOn(downloads, 'resolveDownloadSource').mockImplementationOnce((_, signal) => hold(signal));
      else
        vi.spyOn(transfer, 'selectDownloadSource').mockImplementationOnce((_a, _b, _c, signal) => hold(signal));
      const controller = new AbortController();
      const result = fixture.driver.downloadUpdate(controller.signal).catch(error => error);
      const journal = path.join(cacheDirectory(), 'release-cache.json');
      const snapshot = path.join(root, 'interrupted.json');
      try {
        await Promise.race([started.promise, result]);
        expect((await state()).download).toEqual(info);
        expect((await state()).partial).toBeUndefined();
        if (action === 'crash') await copyFile(journal, snapshot);
        if (action === 'cancel') {
          controller.abort();
          await result;
          expect(fixture.driver.isAutomaticDownloadAllowed?.()).toBe(false);
        }
      } finally {
        await fixture.driver.dispose?.();
      }
      expect(await result).toMatchObject({ name: 'AbortError' });
      expect(fixture.updater.task).not.toHaveBeenCalled();
      // Restore exactly the state on disk before the interrupted process had a chance to clean up.
      if (action === 'crash') await copyFile(snapshot, journal);
      const restarted = setup();
      const service = new UpdateService({
        driver: restarted.driver, currentVersion: '1.0.0', autoDownload: true,
        isInterviewActive: () => false, prepareInstall: async () => true, emit() {},
      });
      try {
        await service.start();
        expect(service.state().phase).toBe('available');
        expect(restarted.updater.task).not.toHaveBeenCalled();
        expect((await state()).download).toBeUndefined();
        expect((await state()).notBefore).toBe(now + updateInterval);
        expect((await service.download()).phase).toBe('downloaded');
        expect(restarted.updater.task).toHaveBeenCalledOnce();
      } finally {
        await service.dispose();
      }
      const offline = setup(async () => { throw Error('offline'); });
      try {
        await offline.driver.checkForUpdates();
        await expect(offline.driver.restoreDownloadedUpdate?.()).resolves.toBe(true);
        expect(offline.requests).not.toHaveBeenCalled();
        expect(offline.updater.task).not.toHaveBeenCalled();
      } finally {
        await offline.driver.dispose?.();
      }
    });
  });
  it.each(['cancel', 'exit'])('cancels an active stock transfer on %s, removes only its partial, and persists cooldown across a clean restart', async action => {
    const fixture = setup();
    await fixture.driver.checkForUpdates();
    fixture.updater.hold = true;
    const started = new Promise<void>((resolve) => {
      fixture.updater.started = resolve;
    });
    const controller = new AbortController();
    const outcome = fixture.driver.downloadUpdate(controller.signal).catch((error: Error) => error);
    await started;
    const pending = fixture.updater.helper.cacheDirForPendingUpdate;
    const temporary = path.join(pending, 'temp-voxcue-' + (await state()).partial.slot + '-' + name);
    expect(await readFile(temporary, 'utf8')).toBe('partial');
    const unrelated = path.join(pending, name);
    await writeFile(unrelated, 'other release');
    if (action === 'cancel') {
      controller.abort();
      await outcome;
      expect(fixture.driver.isAutomaticDownloadAllowed?.()).toBe(false);
    }
    await fixture.driver.dispose?.();
    expect(((await outcome) as Error).name).toBe('AbortError');
    expect((await state()).download).toBeUndefined();
    await expect(readFile(temporary)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(unrelated, 'utf8')).toBe('other release');
    expect(setup().driver.isAutomaticDownloadAllowed?.()).toBe(false);
  });
  it('aborts a pending release read on dispose while preserving the durable failed-attempt throttle', async () => {
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cancelled = vi.fn();
    const fixture = setup(async () => {
      entered();
      return new Response(new ReadableStream({ cancel: cancelled }));
    });
    const outcome = fixture.driver.checkForUpdates().catch((error: Error) => error);
    await started;
    await fixture.driver.dispose?.();
    expect(((await outcome) as Error).name).toBe('AbortError');
    expect(cancelled).toHaveBeenCalled();
    const restarted = setup();
    await expect(restarted.driver.checkForUpdates()).rejects.toThrow('hourly');
    expect(restarted.requests).not.toHaveBeenCalled();
    await restarted.driver.dispose?.();
  });
  it('reports cleanup failure without recursively deleting an unexpected directory and retains its journal for retry', async () => {
    const fixture = setup();
    await fixture.driver.checkForUpdates();
    fixture.updater.hold = true;
    const started = new Promise<void>((resolve) => {
      fixture.updater.started = resolve;
    });
    const outcome = fixture.driver.downloadUpdate().catch((error: Error) => error);
    await started;
    const temporary = path.join(root, 'stock', 'pending', 'temp-voxcue-' + (await state()).partial.slot + '-' + name);
    await unlink(temporary);
    await mkdir(temporary);
    await writeFile(path.join(temporary, 'keep.txt'), 'unknown directory contents');
    await expect(fixture.driver.dispose?.()).rejects.toThrow('Unsafe partial');
    expect(((await outcome) as Error).name).not.toBe('AbortError');
    expect((await state()).download.version).toBe(info.version);
    expect((await state()).notBefore).toBe(now + updateInterval);
    expect(await readFile(path.join(temporary, 'keep.txt'), 'utf8')).toBe(
      'unknown directory contents',
    );
  });
});
