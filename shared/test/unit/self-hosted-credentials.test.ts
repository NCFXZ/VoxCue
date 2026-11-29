import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { profileDirectory } from '../../electron/accountProfilePaths';
import { parseSelfHostedServerInput } from '../../electron/contracts/selfHostedServers';
import { readSelfHostedServerRecords, SelfHostedServerStore } from '../../electron/backend/selfHosted/store';

vi.mock('electron', () => ({ safeStorage: { isEncryptionAvailable: () => false } }));

const encryption = () => ({
  encrypt: (value: string) => Buffer.from(value).reverse(),
  decrypt: vi.fn((value: Buffer) => Buffer.from(value).reverse().toString()),
});
const model = parseSelfHostedServerInput({ kind: 'model', name: 'Synthetic model', url: 'https://synthetic.example.test/v1' });
const speech = parseSelfHostedServerInput({ kind: 'speech', name: 'Synthetic speech', url: 'https://synthetic.example.test/v1', protocol: 'sentence' });
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'voxcue-server-records-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('checks both model and speech records in active and inactive profiles, including encrypted empty tokens', async () => {
  const crypto = encryption();
  for (const owner of ['local', 'account:00000000-0000-4000-8000-000000000001']) {
    const store = new SelfHostedServerStore(profileDirectory(root, owner), crypto);
    await store.save(model, 'synthetic-token');
    await store.save(speech, '');
    await store.dispose();
  }
  expect(await readSelfHostedServerRecords(root, crypto.decrypt)).toBe(true);
  expect(crypto.decrypt).toHaveBeenCalledTimes(4);
});

it('does not open the system vault when profiles or server records are absent or empty', async () => {
  const decrypt = vi.fn();
  expect(await readSelfHostedServerRecords(root, decrypt)).toBe(false);
  const profile = profileDirectory(root, 'local');
  await mkdir(profile, { recursive: true });
  expect(await readSelfHostedServerRecords(root, decrypt)).toBe(false);
  await mkdir(path.join(profile, 'auth-data'));
  expect(await readSelfHostedServerRecords(root, decrypt)).toBe(false);
  await writeFile(path.join(profile, 'auth-data', 'self-hosted.json'), JSON.stringify({ version: 1, selected: null, servers: [] }));
  expect(await readSelfHostedServerRecords(root, decrypt)).toBe(false);
  expect(decrypt).not.toHaveBeenCalled();
});

it.each(['invalid JSON', 'unknown version', 'unknown config', 'redirected destination', 'token mismatch'])('fails closed for %s', async failure => {
  const crypto = encryption();
  const profile = profileDirectory(root, 'local');
  const store = new SelfHostedServerStore(profile, crypto);
  await store.save(model, 'synthetic-token');
  await store.dispose();
  const file = path.join(profile, 'auth-data', 'self-hosted.json');
  const document = JSON.parse(await readFile(file, 'utf8'));
  if (failure === 'unknown version') document.version = 2;
  if (failure === 'unknown config') document.servers[0].config.unknown = true;
  if (failure === 'redirected destination') document.servers[0].config.url = 'https://redirected.example.test/v1';
  if (failure === 'token mismatch') document.servers[0].hasToken = false;
  await writeFile(file, failure === 'invalid JSON' ? '{' : JSON.stringify(document));
  await expect(readSelfHostedServerRecords(root, crypto.decrypt)).rejects.toThrow(failure === 'unknown config' ? '服务器配置无效' : '记录无效');
});

it('checks an empty-token record with the injected candidate decryptor and preserves its failure', async () => {
  const profile = profileDirectory(root, 'local');
  const store = new SelfHostedServerStore(profile, encryption());
  await store.save(speech, '');
  await store.dispose();
  const decrypt = vi.fn(async () => { throw Error('synthetic candidate cannot decrypt'); });
  await expect(readSelfHostedServerRecords(root, decrypt)).rejects.toThrow('candidate cannot decrypt');
  expect(decrypt).toHaveBeenCalledOnce();
});

it('refuses a redirected auth directory without decrypting records outside the profile', async () => {
  const crypto = encryption();
  const source = profileDirectory(root, 'local');
  const store = new SelfHostedServerStore(source, crypto);
  await store.save(model, 'synthetic-token');
  await store.dispose();
  const other = profileDirectory(root, 'demo');
  await mkdir(other);
  await symlink(path.join(source, 'auth-data'), path.join(other, 'auth-data'), 'junction');
  await expect(readSelfHostedServerRecords(root, crypto.decrypt)).rejects.toThrow('记录无效');
});

it('refuses a redirected server-record path before opening its contents', async () => {
  const profile = profileDirectory(root, 'local');
  const directory = path.join(profile, 'auth-data');
  const target = path.join(root, 'synthetic-unrelated');
  await mkdir(directory, { recursive: true });
  await mkdir(target);
  await symlink(target, path.join(directory, 'self-hosted.json'), 'junction');
  const decrypt = vi.fn();
  await expect(readSelfHostedServerRecords(root, decrypt)).rejects.toThrow('记录无效');
  expect(decrypt).not.toHaveBeenCalled();
});
