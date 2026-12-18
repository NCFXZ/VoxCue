import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer, Server } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { holdOperationLease, operationLeaseAbsent } from '../../electron/backend/operationLease';

describe.skipIf(process.platform !== 'darwin')('macOS operation leases', () => {
  let root: string, token: string;
  beforeEach(async () => {
    root = await mkdtemp('/private/tmp/vcl-');
    token = randomUUID().replaceAll('-', '');
    vi.stubEnv('TMPDIR', root);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rmdir(root);
  });

  it('uses a short private socket discoverable by a second process with a different TMPDIR', async () => {
    const long = path.join(root, '临时'.repeat(18));
    await mkdir(long, { mode: 0o700 });
    vi.stubEnv('TMPDIR', long);
    const listen = vi.spyOn(Server.prototype, 'listen');
    const probe = async () => {
      const entry = new URL('../../electron/backend/operationLease.ts', import.meta.url);
      const script = 'const {operationLeaseAbsent} = await import(process.argv[1]);' +
        'console.log(await operationLeaseAbsent("recording-transfer", process.argv[2]))';
      const { stdout } = await promisify(execFile)(process.execPath,
        ['--input-type=module', '-e', script, entry.href, token], { env: { TMPDIR: root }, timeout: 5000 });
      return stdout.trim();
    };
    try {
      const release = await holdOperationLease('recording-transfer', token);
      try {
        const address = String(listen.mock.calls[0][0]);
        expect(Buffer.byteLength(address)).toBeLessThan(104);
        const parent = await lstat(path.dirname(address));
        expect(parent.isDirectory()).toBe(true);
        expect(parent.uid).toBe(process.getuid!());
        expect(parent.mode & 0o777).toBe(0o700);
        expect(await probe()).toBe('false');
        expect(await operationLeaseAbsent('component', token)).toBe(true);
      } finally { await release(); }
      expect(await operationLeaseAbsent('recording-transfer', token)).toBe(true);
      expect(await probe()).toBe('true');
    } finally { await rmdir(long); }
  });

  it('protects a running previous version and keeps the short private legacy address visible to it', async () => {
    const legacy = path.join(root, 'vce-' + token);
    const server = createServer(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(legacy, resolve));
    try {
      expect(await operationLeaseAbsent('account-export', token)).toBe(false);
      await expect(holdOperationLease('account-export', token)).rejects.toThrow();
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    const release = await holdOperationLease('account-export', token);
    try { expect((await lstat(legacy)).isSocket()).toBe(true); }
    finally { await release(); }
    expect(await operationLeaseAbsent('account-export', token)).toBe(true);
  });

  it('keeps a legacy listener at the Darwin pathname limit', async () => {
    const name = 'vcc-' + token;
    const parent = path.join(root, 'x'.repeat(104 - root.length - name.length - 2));
    await mkdir(parent, { mode: 0o700 });
    vi.stubEnv('TMPDIR', parent);
    try {
      const release = await holdOperationLease('component', token);
      try { expect((await lstat(path.join(parent, name))).isSocket()).toBe(true); }
      finally { await release(); }
    } finally { await rmdir(parent); }
  });

  it('protects a stage if the legacy directory cannot be inspected', async () => {
    const broken = path.join(root, 'loop');
    await symlink(broken, broken);
    vi.stubEnv('TMPDIR', broken);
    try { expect(await operationLeaseAbsent('component', token)).toBe(false); }
    finally { await unlink(broken); }
  });

  it('treats a replaced endpoint as unknown instead of authorizing cleanup', async () => {
    const legacy = path.join(root, 'vcs-' + token);
    await writeFile(legacy, 'unrelated', { flag: 'wx' });
    try {
      expect(await operationLeaseAbsent('account-export-stage', token)).toBe(false);
      expect(await readFile(legacy, 'utf8')).toBe('unrelated');
    } finally { await unlink(legacy); }
  });
});
