import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { publicModelCache } from '../../../shared/scripts/public-model-cache.mjs';
import { sileroLicense, sileroModel } from '../../../shared/scripts/silero-assets.mjs';
import { prepareSilero } from '../../scripts/prepare-silero.mjs';

vi.mock('../../../shared/scripts/silero-assets.mjs', async importOriginal => {
  const { createHash } = await import('node:crypto');
  const asset = (name: string) => ({
    name, url: name, bytes: name.length, sha256: createHash('sha256').update(name).digest('hex'),
  });
  return { ...await importOriginal(), sileroModel: asset('synthetic-model'), sileroLicense: asset('synthetic-license') };
});

let root: string;
const download = vi.fn();
beforeEach(async () => {
  root = await mkdtemp(path.join(testRoot, 'mac-silero-'));
  vi.spyOn(os, 'homedir').mockReturnValue(root);
  vi.stubEnv('VOXCUE_SILERO_CACHE', undefined);
  vi.stubEnv('npm_config_offline', 'true');
  vi.stubGlobal('fetch', download.mockReset().mockRejectedValue(Error('unexpected network')));
  await mkdir(publicModelCache('files'), { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('requires both verified files offline before publishing the model and its license', async () => {
  const native = path.join(root, 'native'), licenses = path.join(root, 'licenses');
  await writeFile(publicModelCache('files', sileroModel.sha256), sileroModel.name);
  await expect(prepareSilero(native, licenses)).rejects.toThrow(sileroLicense.name);
  await expect(stat(native)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(publicModelCache('files', sileroLicense.sha256), sileroLicense.name);
  await prepareSilero(native, licenses);
  expect(download).not.toHaveBeenCalled();
  expect(await readFile(path.join(native, sileroModel.name), 'utf8')).toBe(sileroModel.name);
  expect(await readFile(path.join(licenses, sileroLicense.name), 'utf8')).toBe(sileroLicense.name);
});

it('preserves corrupt originals and reuses separately verified recovery files offline', async () => {
  const assets = [sileroModel, sileroLicense];
  for (const asset of assets)
    await writeFile(publicModelCache('files', asset.sha256), Buffer.alloc(asset.bytes));
  vi.stubEnv('npm_config_offline', 'false');
  download.mockImplementation((url: string) => new Response(url))
    .mockReturnValueOnce(new Response(Buffer.alloc(sileroModel.bytes)));
  await expect(prepareSilero(path.join(root, 'invalid'))).rejects.toThrow('SHA-256 mismatch');
  await prepareSilero(path.join(root, 'first'));
  vi.stubEnv('npm_config_offline', 'true');
  download.mockRejectedValue(Error('unexpected network'));
  const second = path.join(root, 'second');
  await prepareSilero(second);
  expect(download).toHaveBeenCalledTimes(3);
  for (const asset of assets) {
    expect(await readFile(publicModelCache('files', asset.sha256))).toEqual(Buffer.alloc(asset.bytes));
    expect(await readFile(path.join(second, asset.name), 'utf8')).toBe(asset.name);
  }
});
