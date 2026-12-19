import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';

export const imageReceipt = '.images-owner';
const changed = () => Error('临时导出路径已变化。');
const identity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs].join('/');
const version = (stat: BigIntStats) => [identity(stat), stat.size, stat.mtimeNs].join('/');

export async function stageIdentity(root: string) {
  const stat = await lstat(root, { bigint: true });
  if (!stat.isDirectory() || await realpath(root) !== root ||
      (process.getuid && stat.uid !== BigInt(process.getuid()))) throw changed();
  return identity(stat);
}

// Keep the receipt outside the ZIP input. An interrupted write must never grant
// ownership of another file at the same numeric name on the next launch.
export async function createImageStage(root: string) {
  const folder = path.join(root, 'images');
  await mkdir(folder, { mode: 0o700 });
  const directory = await stageIdentity(folder);
  const receipt = await open(path.join(root, imageReceipt), 'wx', 0o600);
  try { await receipt.writeFile(directory + '\n'); }
  catch (error) { await receipt.close(); throw error; }
  return {
    folder,
    close: () => receipt.sync().finally(() => receipt.close()),
    async write(index: number, image: { extension: string; bytes: Buffer }, signal: AbortSignal) {
      if (!['jpg', 'png'].includes(image.extension) || await stageIdentity(folder) !== directory) throw changed();
      const name = index + '.' + image.extension;
      const file = path.join(folder, name);
      const handle = await open(file, 'wx', 0o600);
      let created: string;
      try {
        created = identity(await handle.stat({ bigint: true }));
        // Persist the exclusive allocation before any plaintext. Only the final
        // unfinished entry can use this identity without the completed version.
        await receipt.writeFile('+' + name + ' ' + created + '\n');
        await receipt.sync();
        await handle.writeFile(image.bytes, { signal });
      } finally { await handle.close(); }
      // Windows can defer the final write timestamp until the last writer closes.
      const stat = await lstat(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || identity(stat) !== created ||
          stat.size !== BigInt(image.bytes.length)) throw changed();
      await receipt.writeFile(name + ' ' + version(stat) + '\n');
    },
  };
}

export async function removeImageStage(root: string) {
  const folder = path.join(root, 'images'), marker = path.join(root, imageReceipt);
  const absent = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; };
  const info = await lstat(marker, { bigint: true }).catch(absent);
  if (!info) {
    // A legacy or interrupted allocation has no proof of ownership of its contents.
    await rmdir(folder).catch(absent);
    return;
  }
  if (!info.isFile() || info.nlink !== 1n || info.size > 2097152n ||
      (process.getuid && info.uid !== BigInt(process.getuid()))) throw changed();
  const [directory, ...entries] = (await readFile(marker, 'utf8')).trimEnd().split('\n');
  const current = await stageIdentity(folder).catch(absent);
  if (current) {
    if (current !== directory) throw changed();
    let failure: unknown;
    for (const [index, entry] of entries.entries()) {
      const pending = entry.startsWith('+');
      if (pending && index !== entries.length - 1) continue;
      const [name, original] = (pending ? entry.slice(1) : entry).split(' ');
      if (!/^[1-9]\d{0,4}\.(png|jpg)$/.test(name)) throw changed();
      const file = path.join(folder, name);
      try {
        const stat = await lstat(file, { bigint: true }).catch(absent);
        if (!stat) continue;
        if (!stat.isFile() || stat.nlink !== 1n || (pending ? identity(stat) : version(stat)) !== original)
          throw changed();
        await unlink(file);
      } catch (error) {
        // Keep the receipt for retry, but don't strand the other verified images.
        if (await stageIdentity(folder) !== directory || version(await lstat(marker, { bigint: true })) !== version(info))
          throw changed();
        failure ??= error;
      }
    }
    if (failure) throw failure;
    if (await stageIdentity(folder) !== directory) throw changed();
    await rmdir(folder);
  }
  if (version(await lstat(marker, { bigint: true })) !== version(info)) throw changed();
  await unlink(marker);
}
