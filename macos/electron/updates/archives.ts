import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { atomicFile, syncDirectory } from '../../../shared/electron/backend/atomicFile';
import {
  validatePlatformUpdate,
  type PlatformUpdateInfo,
} from '../../../shared/electron/backend/updates/cache';
import { compareVersions } from '../../../shared/electron/backend/updates/releases';
import { signedMacUpdate } from './manifest';
import { openArchive, sameArchiveVersion, verifyDownload } from './download';
import type { Stats } from 'node:fs';

type OwnedArchive = PlatformUpdateInfo & { fileIdentity?: string; slot?: string };
const identity = (stat: Stats) => [stat.dev, stat.ino, stat.birthtimeMs].join('/');
const byteLimit = 256 * 1024;
const itemLimit = 64;
const digest = (data: string) => createHash('sha256').update(data).digest('hex');
const serialize = (items: OwnedArchive[]) => JSON.stringify({ version: 1, items });
const privateFile = (stat: Stats) =>
  stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid!() && !(stat.mode & 0o077);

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
  private async load(file = this.file, hash?: string): Promise<OwnedArchive[]> {
    let info;
    try {
      info = await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    if (!privateFile(info)) throw Error('Unsafe Mac archive ownership record');
    const input = await openArchive(file);
    let raw: string | undefined;
    try {
      if (!sameArchiveVersion(info, await input.stat())) throw Error('Mac archive ownership changed');
      if (info.size <= byteLimit) raw = await input.readFile('utf8');
    } finally { await input.close(); }
    if (!sameArchiveVersion(info, await lstat(file))) throw Error('Mac archive ownership changed');
    try {
      if (raw === undefined || (hash && digest(raw) !== hash)) throw Error('Invalid Mac archive ownership record');
      return this.decode(raw);
    } catch (error) {
      // Only malformed primary contents are recoverable. Never promote any rows
      // from a rejected inventory, or replace a link, a changed file or an unreadable record.
      if (file !== this.file) throw error;
      const current = await lstat(file);
      if (!privateFile(current) || !sameArchiveVersion(info, current) || identity(info) !== identity(current))
        throw Error('Mac archive ownership changed');
      await rename(file, file + '.' + randomUUID() + '.recovery');
      await syncDirectory(this.directory);
      return [];
    }
  }
  private decode(raw: string): OwnedArchive[] {
    const value = JSON.parse(raw);
    if (value?.version !== 1 || !Array.isArray(value.items) || value.items.length > itemLimit)
      throw Error('Invalid Mac archive ownership record');
    return value.items.map((item: OwnedArchive) => {
      const info = validatePlatformUpdate(item, 'macos-arm64');
      signedMacUpdate(item, info.selectedRelease, this.publicKey);
      if (item.path !== info.path || item.sha512 !== info.sha512)
        throw Error('Invalid Mac archive reference');
      localArchivePath(this.directory, info.path, item.slot);
      // Keep the authenticated metadata, including its signature.
      return item;
    });
  }
  private async *pages(signal?: AbortSignal) {
    for (const name of await readdir(this.directory)) {
      signal?.throwIfAborted();
      const match = /^archive-ownership-v1-([a-f0-9]{64})-[a-f0-9]{32}\.json$/.exec(name);
      if (!match) continue;
      const file = path.join(this.directory, name);
      try {
        const stat = await lstat(file);
        const items = await this.load(file, match[1]);
        if (items.length) yield { file, stat, items };
      } catch { /* A damaged page grants no ownership over its ZIPs or other pages. */ }
    }
  }
  private async find(matches: (item: OwnedArchive) => boolean) {
    const current = (await this.load()).reverse().find(matches);
    if (current) return current;
    for await (const page of this.pages()) {
      const archived = page.items.reverse().find(matches);
      if (archived) return archived;
    }
  }
  async slot(name: string, sha512: string) {
    return (await this.find(item => item.path === name && item.sha512 === sha512))?.slot;
  }
  async owns(info: PlatformUpdateInfo, stat: Stats, slot?: string) {
    return privateFile(stat) && !!await this.find(item =>
      item.path === info.path && item.sha512 === info.sha512 &&
      item.slot === slot && item.fileIdentity === identity(stat));
  }
  async record(info: PlatformUpdateInfo, verified: Stats, slot?: string) {
    signedMacUpdate(info, info.selectedRelease, this.publicKey);
    const items = (await this.load()).filter(item => item.path !== info.path || item.slot !== slot);
    const file = localArchivePath(path.join(this.directory, 'archives'), info.selectedRelease.binary.name, slot);
    const stat = await lstat(file);
    if (!privateFile(stat) ||
        identity(stat) !== identity(verified) || stat.mtimeMs !== verified.mtimeMs ||
        stat.size !== verified.size) throw Error('Mac update archive changed before recording');
    const item = { ...info, fileIdentity: identity(stat), slot };
    let next = serialize([...items, item]);
    if (items.length >= itemLimit || Buffer.byteLength(next) > byteLimit) {
      next = serialize([item]);
      const previous = serialize(items);
      if (Buffer.byteLength(next) > byteLimit || Buffer.byteLength(previous) > byteLimit)
        throw Error('Mac archive ownership record too large');
      // Publish the immutable old page first. A crash may duplicate receipts, never lose one.
      const name = 'archive-ownership-v1-' + digest(previous) + '-' + randomUUID().replaceAll('-', '') + '.json';
      await atomicFile(path.join(this.directory, name), previous);
    }
    await atomicFile(this.file, next);
  }
  async discardCorrupt(info: PlatformUpdateInfo, observed: Stats, slot?: string, signal?: AbortSignal) {
    if (!await this.owns(info, observed, slot)) return false;
    const file = localArchivePath(path.join(this.directory, 'archives'), info.selectedRelease.binary.name, slot);
    const stat = await lstat(file);
    signal?.throwIfAborted();
    if (!sameArchiveVersion(observed, stat) || identity(stat) !== identity(observed)) return false;
    await unlink(file);
    return true;
  }
  async collect(installed: string, active: (file: string, info: PlatformUpdateInfo) => boolean, signal: AbortSignal) {
    const items = await this.load();
    const retained = await this.collectItems(items, installed, active, signal);
    if (retained.length !== items.length) await atomicFile(this.file, serialize(retained));
    for await (const page of this.pages(signal)) {
      try {
        if ((await this.collectItems(page.items, installed, active, signal)).length) continue;
        const after = await lstat(page.file);
        signal.throwIfAborted();
        if (sameArchiveVersion(page.stat, after) && privateFile(after)) await unlink(page.file);
      } catch { signal.throwIfAborted(); }
    }
  }
  private async collectItems(items: OwnedArchive[], installed: string, active: (file: string, info: PlatformUpdateInfo) => boolean, signal: AbortSignal) {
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
        if (!privateFile(before) || info.fileIdentity !== identity(before))
          throw Error('Unsafe owned update archive');
        const update = signedMacUpdate(info, info.selectedRelease, this.publicKey);
        await verifyDownload(file, update, signal);
        const after = await lstat(file);
        signal.throwIfAborted();
        if (
          active(file, info) ||
          !sameArchiveVersion(before, after) ||
          identity(after) !== info.fileIdentity
        )
          throw Error('Owned update archive changed or became active');
        await unlink(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') retained.push(info);
      }
    }
    signal.throwIfAborted();
    return retained;
  }
}
