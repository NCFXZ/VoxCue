import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { profileDirectory } from '../../electron/accountProfilePaths';

const disk = vi.hoisted(() => ({
  block: false,
  fail: false,
  entered: undefined as (() => void) | undefined,
  release: undefined as (() => void) | undefined,
}));
vi.mock('../../electron/backend/atomicFile', async (original) => {
  const actual = await original<typeof import('../../electron/backend/atomicFile')>();
  return { ...actual, atomicFile: async (...args: Parameters<typeof actual.atomicFile>) => {
    if (disk.block) {
      disk.block = false;
      await new Promise<void>(resolve => { disk.release = resolve; disk.entered?.(); });
    }
    if (disk.fail) { disk.fail = false; throw Error('synthetic disk failure'); }
    return actual.atomicFile(...args);
  } };
});
import { SpeechUsageLedger } from '../../electron/backend/speech/usage';

let root: string;
const ledgers: SpeechUsageLedger[] = [];
const work: Promise<unknown>[] = [];
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-speech-usage-')); });
afterEach(async () => {
  disk.block = disk.fail = false;
  disk.release?.();
  disk.entered = disk.release = undefined;
  await Promise.allSettled(work.splice(0));
  await Promise.all(ledgers.splice(0).map(ledger => ledger.dispose()));
  await rm(root, { recursive: true, force: true });
});
function ledger(owner = 'local') {
  const directory = path.join(profileDirectory(root, owner), 'speech-usage');
  const instance = new SpeechUsageLedger(directory);
  ledgers.push(instance);
  return { instance, directory };
}

it('starts empty, serializes concurrent requests and persists rounded audio milliseconds across restarts', async () => {
  const { instance, directory } = ledger();
  expect(await instance.get('openai')).toEqual({ requests: 0, audioMs: 0 });
  const durations = [0, 200.125, 1024 / 16, 4802 / 24];
  const writing = durations.map((duration, index) => instance.add('openai', undefined, `request-${index}`, duration));
  const reading = instance.get('openai');
  await Promise.all(writing);
  expect(await reading).toMatchObject({ requests: 4, audioMs: durations.reduce((sum, duration) => sum + Math.round(duration), 0) });
  expect((await reading).updatedAt).toEqual(expect.any(Number));
  const reopened = new SpeechUsageLedger(directory);
  ledgers.push(reopened);
  expect(await reopened.get('openai')).toEqual(await instance.get('openai'));
  expect(await readdir(directory)).not.toContain(expect.stringMatching(/\.tmp$/));
});

it('deduplicates one remote request after reopening while keeping profile, provider and region scopes independent', async () => {
  const local = ledger();
  const cloud = ledger('account:00000000-0000-4000-8000-000000000001');
  await local.instance.add('aliyun', 'beijing', 'same-request', 160);
  await local.instance.add('aliyun', 'beijing', 'same-request', 999);
  await local.instance.add('aliyun', 'singapore', 'same-request', 320);
  await local.instance.add('openai', undefined, 'same-request', 80);
  await cloud.instance.add('aliyun', 'beijing', 'same-request', 640);
  const reopened = new SpeechUsageLedger(local.directory);
  ledgers.push(reopened);
  await reopened.add('aliyun', 'beijing', 'same-request', 999);
  expect(await reopened.get('aliyun', 'beijing')).toMatchObject({ requests: 1, audioMs: 160 });
  expect(await reopened.get('aliyun')).toMatchObject({ requests: 1, audioMs: 160 });
  expect(await reopened.get('aliyun', 'singapore')).toMatchObject({ requests: 1, audioMs: 320 });
  expect(await reopened.get('openai')).toMatchObject({ requests: 1, audioMs: 80 });
  expect(await reopened.get('volcengine')).toEqual({ requests: 0, audioMs: 0 });
  expect(await cloud.instance.get('aliyun', 'beijing')).toMatchObject({ requests: 1, audioMs: 640 });
});

it('reports corrupt records and preserves their bytes instead of replacing them with zero usage', async () => {
  const { instance, directory } = ledger();
  await instance.add('openai', undefined, 'before-corruption', 200);
  const [name] = await readdir(directory);
  const file = path.join(directory, name);
  const corrupt = '{synthetic broken local usage';
  await writeFile(file, corrupt);
  await expect(instance.get('openai')).rejects.toThrow();
  await expect(instance.add('openai', undefined, 'after-corruption', 400)).rejects.toThrow();
  expect(await instance.get('aliyun', 'singapore')).toEqual({ requests: 0, audioMs: 0 });
  await instance.add('aliyun', 'singapore', 'independent-region', 128);
  expect(await instance.get('aliyun', 'singapore')).toMatchObject({ requests: 1, audioMs: 128 });
  expect(await readFile(file, 'utf8')).toBe(corrupt);
});

it('surfaces a failed write, retains previous durable totals and allows a later retry', async () => {
  const { instance, directory } = ledger();
  await instance.add('openai', undefined, 'first', 100);
  disk.fail = true;
  await expect(instance.add('openai', undefined, 'second', 200)).rejects.toThrow();
  await expect(instance.get('openai')).rejects.toThrow();
  expect(await instance.get('aliyun', 'beijing')).toEqual({ requests: 0, audioMs: 0 });
  await instance.add('aliyun', 'beijing', 'independent-write', 64);
  expect(await instance.get('aliyun', 'beijing')).toMatchObject({ requests: 1, audioMs: 64 });
  await expect(instance.get('openai')).rejects.toThrow();
  const reopened = new SpeechUsageLedger(directory);
  ledgers.push(reopened);
  expect(await reopened.get('openai')).toMatchObject({ requests: 1, audioMs: 100 });
  await instance.add('openai', undefined, 'second', 200);
  expect(await instance.get('openai')).toMatchObject({ requests: 2, audioMs: 300 });
  expect((await readdir(directory)).every(name => name.endsWith('.json'))).toBe(true);
});

it('waits for in-flight persistence before disposal and rejects late requests without recreating erased data', async () => {
  const { instance, directory } = ledger();
  disk.block = true;
  const entered = new Promise<void>(resolve => { disk.entered = resolve; });
  const adding = instance.add('openai', undefined, 'in-flight', 512);
  work.push(adding);
  await entered;
  let disposed = false;
  const disposing = instance.dispose().then(() => { disposed = true; });
  const again = instance.dispose();
  work.push(disposing, again);
  await expect(instance.add('openai', undefined, 'too-late', 128)).rejects.toThrow();
  await Promise.resolve();
  expect(disposed).toBe(false);
  disk.release!();
  await Promise.all([adding, disposing, again]);
  const reopened = new SpeechUsageLedger(directory);
  ledgers.push(reopened);
  expect(await reopened.get('openai')).toMatchObject({ requests: 1, audioMs: 512 });
  await reopened.dispose();
  await rm(directory, { recursive: true });
  await expect(instance.add('openai', undefined, 'after-erasure', 100)).rejects.toThrow();
  await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});
