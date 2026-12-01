import { lstat, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { atomicFile } from '../../../shared/electron/backend/atomicFile';
import {
  validatePlatformUpdate,
  type PlatformUpdateInfo,
} from '../../../shared/electron/backend/updates/cache';
import { compareVersions } from '../../../shared/electron/backend/updates/releases';
import { signedMacUpdate } from './manifest';
import { verifyDownload } from './download';
import type { Stats } from 'node:fs';

type OwnedArchive = PlatformUpdateInfo & { fileIdentity?: string; slot?: string };
const identity = (stat: Stats) => [stat.dev, stat.ino, stat.birthtimeMs].join('/');

export function localArchivePath(directory: string, name: string, slot?: string) {
  if (slot !== undefined && (typeof slot !== 'string' || !/^[a-f0-9]{32}$/.test(slot)))
    throw Error('Invalid Mac archive slot');
  return path.join(directory, slot ? slot + '-' + name : name);
}

/** Records only downloads completed by this implementation; never scans legacy files. */
export class MacArchiveOwnership {
  private readonly file: string;
  constructor(
    private directory: string,
    private publicKey: string,
  ) {
    this.file = path.join(directory, 'archive-ownership-v1.json');
  }
  private async load(): Promise<OwnedArchive[]> {
    let info;
    try {
      info = await lstat(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid!() ||
      info.nlink !== 1 ||
      info.size > 256 * 1024 ||
      info.mode & 0o077
    )
      throw Error('Unsafe Mac archive ownership record');
    const value = JSON.parse(await readFile(this.file, 'utf8'));
    if (value?.version !== 1 || !Array.isArray(value.items) || value.items.length > 64)
      throw Error('Invalid Mac archive ownership record');
    return value.items.map((item: unknown) => {
      const info = validatePlatformUpdate(item, 'macos-arm64');
      signedMacUpdate(item, info.selectedRelease, this.publicKey);
      // Keep the authenticated metadata, including its signature.
      return item as OwnedArchive;
    });
  }
  private save(items: OwnedArchive[]) {
    return atomicFile(this.file, JSON.stringify({ version: 1, items }));
  }
  async slot(name: string, sha512: string) {
    return (await this.load()).find(item => item.path === name && item.sha512 === sha512)?.slot;
  }
  async record(info: PlatformUpdateInfo, verified: Stats, slot?: string) {
    signedMacUpdate(info, info.selectedRelease, this.publicKey);
    const items = (await this.load()).filter((item) => item.path !== info.path);
    if (items.length >= 64) return;
    const file = localArchivePath(path.join(this.directory, 'archives'), info.selectedRelease.binary.name, slot);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || stat.mode & 0o077 ||
        identity(stat) !== identity(verified) || stat.mtimeMs !== verified.mtimeMs ||
        stat.size !== verified.size) throw Error('Mac update archive changed before recording');
    await this.save([...items, { ...info, fileIdentity: identity(stat), slot }]);
  }
  async discardCorrupt(info: PlatformUpdateInfo, observed: Stats, slot?: string, signal?: AbortSignal) {
    const record = (await this.load()).find((item) =>
      item.path === info.path && item.sha512 === info.sha512 && item.slot === slot && item.fileIdentity === identity(observed));
    if (!record) return false;
    const file = localArchivePath(path.join(this.directory, 'archives'), info.selectedRelease.binary.name, slot);
    const stat = await lstat(file);
    signal?.throwIfAborted();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || stat.mode & 0o077 ||
        identity(stat) !== record.fileIdentity || stat.size !== observed.size ||
        stat.ctimeMs !== observed.ctimeMs) return false;
    await unlink(file);
    return true;
  }
  async collect(installed: string, active: (file: string, info: PlatformUpdateInfo) => boolean, signal: AbortSignal) {
    const items = await this.load();
    const retained: OwnedArchive[] = [];
    for (const info of items) {
      signal.throwIfAborted();
      const file = localArchivePath(path.join(this.directory, 'archives'), info.selectedRelease.binary.name, info.slot);
      // The ZIP of the running release is the next differential's baseline.
      if (compareVersions(info.version, installed) >= 0 || active(file, info)) {
        retained.push(info);
        continue;
      }
      try {
        const before = await lstat(file);
        if (
          !before.isFile() ||
          before.isSymbolicLink() ||
          before.uid !== process.getuid!() ||
          before.mode & 0o077 ||
          before.nlink !== 1 ||
          info.fileIdentity !== identity(before)
        )
          throw Error('Unsafe owned update archive');
        const update = signedMacUpdate(info, info.selectedRelease, this.publicKey);
        await verifyDownload(file, update, signal);
        const after = await lstat(file);
        signal.throwIfAborted();
        if (
          active(file, info) ||
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          after.isSymbolicLink() ||
          after.nlink !== 1 ||
          identity(after) !== info.fileIdentity
        )
          throw Error('Owned update archive changed or became active');
        await unlink(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') retained.push(info);
      }
    }
    signal.throwIfAborted();
    if (retained.length !== items.length) await this.save(retained);
  }
}
