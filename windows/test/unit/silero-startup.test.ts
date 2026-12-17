import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { sileroModel } from '../../../shared/scripts/silero-assets.mjs';

it('uses a verified local Silero source even when both public copies are corrupt', async () => {
  const root = await mkdtemp(path.join(testRoot, 'silero-repair-'));
  const bin = path.join(root, 'native');
  const asset = (name: string) => ({ name, bytes: name.length, sha256: createHash('sha256').update(name).digest('hex') });
  const model = asset('silero_vad.onnx'), license = asset('LICENSE-silero.txt');
  vi.stubEnv('LOCALAPPDATA', root);
  vi.doMock('../../../shared/scripts/silero-assets.mjs', async importOriginal => ({
    ...await importOriginal(), sileroModel: model, sileroLicense: license,
  }));
  try {
    const { publicModelCache } = await import('../../../shared/scripts/public-model-cache.mjs');
    const { prepareSilero } = await import('../../scripts/prepare-silero.mjs');
    for (const file of [model, license]) {
      await writeFile(path.join(root, file.name), file.name);
      for (const slot of ['files', 'recovered']) {
        await mkdir(publicModelCache(slot), { recursive: true });
        await writeFile(publicModelCache(slot, file.sha256), 'corrupt');
      }
    }
    await prepareSilero(bin, bin, [root], 'cache-only');
    for (const file of [model, license]) {
      expect(await readFile(path.join(bin, file.name), 'utf8')).toBe(file.name);
      expect(await readFile(publicModelCache('recovered', file.sha256), 'utf8')).toBe('corrupt');
    }
  } finally {
    vi.doUnmock('../../../shared/scripts/silero-assets.mjs');
    vi.unstubAllEnvs();
  }
});

it('无缓存断网可开发启动，严格准备仍拒绝相同大小的损坏资源', async () => {
  const root = await mkdtemp(path.join(testRoot, 'qwen-offline-'));
  const windows = path.join(root, 'windows');
  const scripts = path.join(windows, 'scripts');
  const shared = path.join(root, 'shared/scripts');
  await Promise.all([mkdir(scripts, { recursive: true }), mkdir(shared, { recursive: true })]);
  const cli = path.join(scripts, 'prepare-silero.mjs');
  await copyFile(new URL('../../scripts/prepare-silero.mjs', import.meta.url), cli);
  await copyFile(new URL('../../../shared/scripts/silero-assets.mjs', import.meta.url), path.join(shared, 'silero-assets.mjs'));
  await copyFile(new URL('../../../shared/scripts/public-model-cache.mjs', import.meta.url), path.join(shared, 'public-model-cache.mjs'));
  const run = (args: string[], stub: string) => spawnSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(stub), cli, ...args,
  ], { cwd: windows, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: path.join(root, 'cache'), VOXCUE_SILERO_CACHE: '', npm_config_offline: 'true' } });

  const offline = 'globalThis.fetch = () => { process.exitCode = 99; throw Error("unexpected download"); }';
  for (const flag of ['--cache-only', '--optional-download'])
    expect(run([flag], offline).status).toBe(0);
  const bin = path.join(windows, 'native/bin');
  await expect(stat(bin)).rejects.toMatchObject({ code: 'ENOENT' });

  await mkdir(bin, { recursive: true });
  const file = path.join(bin, sileroModel.name);
  const original = Buffer.alloc(sileroModel.bytes, 1);
  await writeFile(file, original);
  const result = run([], 'globalThis.fetch = async url => new Response(Buffer.alloc(url.endsWith("LICENSE") ? 1075 : 643854, 2));');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('SHA-256 mismatch');
  expect((await readFile(file)).equals(original)).toBe(true);
});
