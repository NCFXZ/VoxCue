import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { cachedPublicFile, publicModelCache } from '../../scripts/public-model-cache.mjs';
import { testRoot } from '../scripts/test-workspace.mjs';

const content = Buffer.from('synthetic public model weights');
const sha256 = createHash('sha256').update(content).digest('hex');
let cacheHome: string;
beforeEach(async () => {
  cacheHome = path.join(testRoot, randomUUID());
  await mkdir(cacheHome);
  vi.spyOn(os, 'homedir').mockReturnValue(cacheHome);
  vi.stubEnv('LOCALAPPDATA', cacheHome);
  vi.stubEnv('XDG_CACHE_HOME', cacheHome);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

test('two projects reuse one verified user cache without downloading twice', async () => {
  const module = pathToFileURL(path.resolve('../shared/scripts/public-model-cache.mjs')).href;
  const marker = path.join(cacheHome, 'downloads');
  const source = `
    import {writeFile, appendFile} from 'node:fs/promises';
    import {cachedPublicFile} from ${JSON.stringify(module)};
    const file = await cachedPublicFile(${JSON.stringify(sha256)}, async temporary => {
      await appendFile(${JSON.stringify(marker)}, ${JSON.stringify('download\n')});
      await writeFile(temporary, ${JSON.stringify(content.toString())});
    });
    console.log(file);
  `;
  const files = [];
  for (const project of ['project-a', 'project-b']) {
    const directory = path.join(cacheHome, project);
    await mkdir(directory);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: directory,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, HOME: cacheHome, USERPROFILE: cacheHome },
    });
    expect(child.status, child.stderr).toBe(0);
    files.push(child.stdout.trim());
  }
  expect(files[0]).toBe(files[1]);
  expect(files[0].startsWith(path.join(cacheHome, 'project-'))).toBe(false);
  expect(await readFile(files[0])).toEqual(content);
  expect(await readFile(marker, 'utf8')).toBe('download\n');
});

test('same-size corrupt cache files are rejected and preserved', async () => {
  const file = publicModelCache('files', sha256);
  await mkdir(path.dirname(file), { recursive: true });
  const corrupt = Buffer.alloc(content.length, 1);
  await writeFile(file, corrupt);
  const populate = vi.fn();
  await expect(cachedPublicFile(sha256, populate)).rejects.toThrow('SHA-256 mismatch');
  expect(populate).not.toHaveBeenCalled();
  expect(await readFile(file)).toEqual(corrupt);
});

test('an opt-in recovery verifies a separate copy and reuses it offline', async () => {
  const file = publicModelCache('files', sha256);
  await mkdir(path.dirname(file), { recursive: true });
  const corrupt = Buffer.alloc(content.length, 1);
  await writeFile(file, corrupt);
  const recovery = { recoverCorrupt: true };
  expect(await cachedPublicFile(sha256, undefined, recovery)).toBeUndefined();
  await expect(cachedPublicFile(sha256, (temp: string) => writeFile(temp, corrupt), recovery))
    .rejects.toThrow('SHA-256 mismatch');
  const recovered = await cachedPublicFile(sha256, (temp: string) => writeFile(temp, content), recovery);
  expect(recovered).not.toBe(file);
  expect(await readFile(recovered)).toEqual(content);
  expect(await cachedPublicFile(sha256, undefined, recovery)).toBe(recovered);
  expect(await readFile(file)).toEqual(corrupt);
  await unlink(file);
  expect(await cachedPublicFile(sha256, undefined, recovery)).toBe(recovered);
  const populate = vi.fn();
  expect(await cachedPublicFile(sha256, populate, recovery)).toBe(recovered);
  expect(populate).not.toHaveBeenCalled();
});

test('failed validation cleans partial files and allows a verified retry', async () => {
  await expect(
    cachedPublicFile(sha256, (file: string) => writeFile(file, 'wrong bytes')),
  ).rejects.toThrow('SHA-256 mismatch');
  expect(await readdir(publicModelCache('files'))).toEqual([]);
  const file = await cachedPublicFile(sha256, (file: string) => writeFile(file, content));
  expect(await readFile(file)).toEqual(content);
  expect(await readdir(path.dirname(file))).toEqual([sha256]);
});

test('concurrent consumers share preparation and receive a complete file', async () => {
  const populate = vi.fn((file: string) => writeFile(file, content));
  const files = await Promise.all([
    cachedPublicFile(sha256, populate),
    cachedPublicFile(sha256, populate),
  ]);
  expect(populate).toHaveBeenCalledTimes(1);
  expect(files[0]).toBe(files[1]);
  expect(await readFile(files[0])).toEqual(content);
});
