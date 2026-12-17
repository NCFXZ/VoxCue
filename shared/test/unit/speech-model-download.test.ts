import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { testRoot } from '../scripts/test-workspace.mjs';
import { speechFiles } from '../../electron/backend/components/speech-files';

async function fixture() {
  const root = await mkdtemp(path.join(testRoot, 'speech-download-'));
  const scripts = path.join(root, 'scripts');
  const catalog = path.join(root, 'electron/backend/components');
  await Promise.all([mkdir(scripts), mkdir(catalog, { recursive: true })]);
  for (const script of ['download-speech-models.mjs', 'public-model-cache.mjs', 'silero-assets.mjs'])
    await copyFile(new URL('../../scripts/' + script, import.meta.url), path.join(scripts, script));
  await writeFile(path.join(scripts, 'workspace.mjs'), 'export default {sharedRoot: process.cwd()}');
  const files = speechFiles.map(({ path: file }) => ({
    path: file, bytes: path.basename(file).length,
    sha256: createHash('sha256').update(path.basename(file)).digest('hex'),
  }));
  await writeFile(path.join(catalog, 'speech-files.ts'), 'export const speechFiles=' + JSON.stringify(files));
  const speech = path.join(root, 'local-models/speech');
  const run = (corrupt = '', readOnly = false, script = 'download-speech-models.mjs') => {
    const stub = `globalThis.fetch = async url => {
      if (process.env.CORRUPT === 'offline') throw Error('Unexpected network request');
      const name = url.endsWith('/LICENSE')
        ? url.includes('snakers4') ? 'LICENSE-silero.txt' : 'LICENSE-sherpa.txt'
        : url.split('/').pop();
      return new Response(name === process.env.CORRUPT ? '-'.repeat(name.length) : name);
    }`;
    return spawnSync(process.execPath, [...(readOnly ? ['--permission', '--allow-fs-read=*'] : []),
      '--import', 'data:text/javascript,' + encodeURIComponent(stub), path.join(scripts, script)], {
      cwd: root, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, HOME: root, LOCALAPPDATA: root, XDG_CACHE_HOME: root, CORRUPT: corrupt },
    });
  };
  return { root, scripts, speech, run };
}

it('reuses verified speech files and their manifest with read-only storage', async () => {
  const { run } = await fixture();
  expect(run().status).toBe(0);
  const result = run('offline', true);
  expect(result.status, result.stderr).toBe(0);
});

it('reuses a verified RAG checkout when its public cache is read-only', async () => {
  const { root, scripts, run } = await fixture();
  const file = path.join(root, 'local-models/rag/multilingual-e5-small');
  await mkdir(file, { recursive: true });
  await writeFile(path.join(file, 'config.json'), '{}');
  await writeFile(path.join(scripts, 'rag-model.json'), JSON.stringify({
    files: { 'config.json': createHash('sha256').update('{}').digest('hex') },
  }));
  const script = 'download-rag-models.mjs';
  await copyFile(new URL('../../scripts/' + script, import.meta.url), path.join(scripts, script));
  const result = run('offline', true, script);
  expect(result.status, result.stderr).toBe(0);
});

it.each(['tokens.txt', 'README.md', 'LICENSE-sherpa.txt', 'LICENSE-silero.txt'])(
  '拒绝同大小但摘要不匹配的语音资源 %s', async name => {
    const { run, speech } = await fixture();
    const result = run(name);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/(?:SHA-256|checksum) mismatch/);
    await expect(readFile(path.join(speech, name))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('模型和两份许可证从本地或公共缓存恢复时无需联网', async () => {
  const { run, speech } = await fixture();
  expect(run().status).toBe(0);
  const manifest = await readFile(path.join(speech, 'manifest.json'), 'utf8');
  expect(run('offline').status).toBe(0);
  await rename(speech, speech + '-backup');
  expect(run('offline').status).toBe(0);
  for (const name of ['tokens.txt', 'LICENSE-sherpa.txt', 'LICENSE-silero.txt'])
    expect(await readFile(path.join(speech, name), 'utf8')).toBe(name);
  expect(await readFile(path.join(speech, 'manifest.json'), 'utf8')).toBe(manifest);
});
