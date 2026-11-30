import { createHash } from 'node:crypto';
import { link, mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import workspace from '../../shared/scripts/workspace.mjs';

export const sparkleVersion = '2.10.0';
const digest = 'c2bf58aa8387266ac179357b1415d6f2635f044da8be41042af32425dae6da0c';
export async function sparkleTools(parent = os.tmpdir()) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64')
    throw Error('Apple Silicon required');
  const cache = path.join(workspace.platformRoot, '.cache/sparkle');
  await mkdir(cache, { recursive: true });
  const archive = path.join(cache, `Sparkle-${sparkleVersion}.tar.xz`);
  let data = await readFile(archive).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!data) {
    const response = await fetch(
      `https://github.com/sparkle-project/Sparkle/releases/download/${sparkleVersion}/Sparkle-${sparkleVersion}.tar.xz`,
      { signal: AbortSignal.timeout(120000) },
    );
    if (!response.ok) throw Error('Sparkle download failed');
    data = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(data).digest('hex') !== digest)
      throw Error('Sparkle checksum mismatch');
    await using download = await mkdtempDisposable(path.join(cache, '.download-'));
    const complete = path.join(download.path, 'archive');
    await writeFile(complete, data, { flag: 'wx' });
    await link(complete, archive).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  if (createHash('sha256').update(data).digest('hex') !== digest)
    throw Error('Sparkle checksum mismatch');
  const tools = await mkdtempDisposable(path.join(parent, 'voxcue-sparkle-'));
  try {
    // The framework and signer must come from the exact bytes just authenticated.
    const unpack = spawnSync('/usr/bin/tar', ['-xf', '-', '-C', tools.path,
      './Sparkle.framework', './bin/sign_update', './LICENSE'], {
      input: data, stdio: ['pipe', 'ignore', 'pipe'], timeout: 30000,
    });
    if (unpack.error || unpack.status !== 0) throw Error('Sparkle extraction failed');
    return tools;
  } catch (error) {
    await tools.remove();
    throw error;
  }
}
