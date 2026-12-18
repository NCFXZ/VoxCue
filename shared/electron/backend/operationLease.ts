import type { Stats } from 'node:fs';
import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

type Operation = 'component' | 'account-export' | 'account-export-stage' | 'recording-transfer';
export const validLeaseToken = (token: unknown): token is string =>
  typeof token === 'string' && /^[a-f0-9]{32}$/.test(token);

function endpoint(operation: Operation, token: string) {
  if (!validLeaseToken(token)) throw Error('Invalid operation lease');
  const prefixes: Record<Operation, string> = {
    component: 'vcc-', 'account-export': 'vce-', 'account-export-stage': 'vcs-', 'recording-transfer': 'vcr-',
  };
  if (!Object.hasOwn(prefixes, operation)) throw Error('Invalid operation');
  return process.platform === 'win32'
    ? '\\\\.\\pipe\\voxcue-' + operation + '-' + token
    : path.join(tmpdir(), prefixes[operation] + token);
}

const privateDirectory = (info: Stats) =>
  info.isDirectory() && info.uid === process.getuid!() && (info.mode & 0o777) === 0o700;

// Darwin limits sun_path to 104 bytes. All processes for this user use the
// same private directory regardless of their launcher's TMPDIR.
async function macEndpoint(legacy: string, create: boolean) {
  const root = '/private/tmp/.voxcue-leases-' + process.getuid!();
  if (create) await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (create || error.code !== 'ENOENT') throw error;
  });
  if (!info) return;
  if (!privateDirectory(info) || await realpath(root) !== root) throw Error('Invalid operation lease directory');
  return path.join(root, path.basename(legacy));
}

async function listen(address: string) {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  server.on('error', () => {});
  server.unref();
  return () => new Promise<void>((resolve) => server.close(() => resolve()));
}

// The OS owns this listener for exactly this operation's lifetime. A recycled
// PID cannot keep an abandoned operation alive, and wall-clock changes do not
// affect ownership. No marker-supplied path or network address is accepted.
export async function holdOperationLease(operation: Operation, token: string) {
  const legacy = endpoint(operation, token);
  if (process.platform !== 'darwin') return listen(legacy);
  const address = (await macEndpoint(legacy, true))!;
  const release = await listen(address);
  try {
    // Keep older clients from reclaiming a live operation in their private temp directory.
    const parent = path.dirname(legacy);
    if (Buffer.byteLength(legacy) > 104 || !privateDirectory(await stat(parent)) ||
        await realpath(parent) === path.dirname(address)) return release;
    const releaseLegacy = await listen(legacy);
    return async () => { await releaseLegacy(); await release(); };
  } catch (error) {
    await release();
    throw error;
  }
}

async function listenerAbsent(address: string): Promise<boolean> {
  if (process.platform === 'darwin') {
    // An overlong legacy address cannot be probed with connect(). Only a
    // missing entry proves absence in that case.
    const info = await lstat(address).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!info) return true;
    if (!info.isSocket() || info.uid !== process.getuid!() || Buffer.byteLength(address) > 104) return false;
  }
  return new Promise((resolve) => {
    const socket = createConnection(address);
    const finish = (absent: boolean) => {
      socket.destroy();
      resolve(absent);
    };
    socket.once('connect', () => finish(false));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      finish(error.code === 'ENOENT' || error.code === 'ECONNREFUSED'),
    );
    // Permission failures, timeouts and unrecognized errors protect the stage.
    socket.setTimeout(500, () => finish(false));
  });
}

export async function operationLeaseAbsent(operation: Operation, token: string): Promise<boolean> {
  const legacy = endpoint(operation, token);
  if (process.platform !== 'darwin') return listenerAbsent(legacy);
  try {
    const address = await macEndpoint(legacy, false);
    return (!address || await listenerAbsent(address)) && await listenerAbsent(legacy);
  } catch { return false; }
}
