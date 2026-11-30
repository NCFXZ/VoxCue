import { open, readFile, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const publishing = new Map<string, { directory: string; done: Promise<void> }>();
const uuid4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const stagingName = new RegExp('^(.+?)\\.(' + uuid4 + '\\.recovery\\.)?' + uuid4 + '\\.tmp$');

/** Publish only fully written data; callers serialize writes to the same destination. */
export function atomicFile(file: string, value: string | Buffer, signal?: AbortSignal) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  const name = path.basename(temporary);
  const done = publish(file, temporary, value, signal).finally(() => publishing.delete(name));
  publishing.set(name, { directory: path.dirname(file), done });
  return done;
}

async function publish(file: string, temporary: string, value: string | Buffer, signal?: AbortSignal) {
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(value);
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await rename(temporary, file);
    await syncDirectory(path.dirname(file));
  } finally {
    await rm(temporary, { force: true });
  }
}

/** After writers retire, discard unpublished copies. unlink never follows the final entry. */
export async function clearAtomicStaging(directory: string, files: readonly string[], recoveryFiles: readonly string[] = []) {
  const matches = (name: string) => {
    const match = stagingName.exec(name);
    return !!match && (match[2] ? recoveryFiles : files).includes(match[1]);
  };
  // A write that started before retirement may not have opened its file yet.
  for (const [name, writer] of publishing)
    if (matches(name) && await realpath(writer.directory) === directory) await writer.done;
  for (const name of await readdir(directory)) {
    if (!matches(name)) continue;
    await unlink(path.join(directory, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

export async function syncDirectory(folder: string) {
  if (process.platform === 'win32') return;
  const directory = await open(folder, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

/** Keep the encrypted original before an explicit recovery replaces unreadable data. */
export async function preserveEncryptedFile(file: string) {
  const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (bytes) await atomicFile(file + '.' + randomUUID() + '.recovery', bytes);
}
