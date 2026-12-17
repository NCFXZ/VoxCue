import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, lstat, mkdir, rm } from 'node:fs/promises';

// Public, immutable downloads only. Installations and test execution copies stay isolated.
export function publicModelCache(...parts) {
  const home = os.homedir();
  const root =
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData/Local'), 'VoxCue/Cache')
      : process.platform === 'darwin'
        ? path.join(home, 'Library/Caches/VoxCue')
        : path.join(process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'VoxCue');
  return path.join(root, 'public-models', ...parts);
}

const pending = new Map();
export async function cachedPublicFile(sha256, populate, { recoverCorrupt = false } = {}) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('A fixed public file SHA-256 is required');
  let file = publicModelCache('files', sha256);
  const key = [file, recoverCorrupt, !!populate].join(':');
  if (pending.has(key)) return pending.get(key);
  const verify = async (candidate) => {
    const info = await lstat(candidate);
    if (!info.isFile() || info.isSymbolicLink()) throw Error('Unsafe public model cache file');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(candidate)) hash.update(chunk);
    if (hash.digest('hex') !== sha256)
      throw Object.assign(Error('Public model cache SHA-256 mismatch'), { code: 'EBADHASH' });
  };
  const work = (async () => {
    try {
      await verify(file);
      return file;
    } catch (error) {
      if (recoverCorrupt && (error.code === 'EBADHASH' || error.code === 'ENOENT')) {
        // Preserve the original in place. Only an independently verified copy can be used.
        const recovered = publicModelCache('recovered', sha256);
        try {
          await verify(recovered);
          return recovered;
        } catch (recoveryError) {
          if (recoveryError.code !== 'ENOENT' &&
              !(error.code === 'ENOENT' && recoveryError.code === 'EBADHASH')) throw recoveryError;
          if (error.code === 'EBADHASH') file = recovered;
        }
      } else if (error.code !== 'ENOENT') throw error;
    }
    if (!populate) return;
    await mkdir(path.dirname(file), { recursive: true });
    const partial = file + '.' + randomUUID() + '.part';
    try {
      await populate(partial);
      await verify(partial);
      // Publish a complete file without replacing a concurrent writer's cache.
      try {
        await link(partial, file);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        await verify(file);
      }
      return file;
    } finally {
      await rm(partial, { force: true });
    }
  })();
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}
