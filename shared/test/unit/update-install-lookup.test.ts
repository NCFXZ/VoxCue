import { afterEach, expect, it, vi } from 'vitest';
import { cnbReleaseIndex, regionLookup } from '../../electron/backend/downloads';
import { fetchInstallUpdate, type ReleaseFetch } from '../../electron/backend/updates/provider';

const checksum = Buffer.alloc(64, 7).toString('base64');
const disconnected = () => { throw Error('net::ERR_INTERNET_DISCONNECTED'); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const stalled = () => new Promise<Response>(() => {});

function fixture(
  country: string,
  intercept?: (url: string, signal: AbortSignal) => Response | void | Promise<Response | void>,
) {
  const calls: string[] = [];
  const controller = new AbortController();
  const verify = vi.fn((version: string) => version);
  const fetcher: ReleaseFetch = async (input, init) => {
    const url = String(input);
    expect(init?.credentials).toBe('omit');
    expect(init?.cache).toBe('no-store');
    const cnb = new URL(url).hostname === 'cnb.cool';
    const index = url === cnbReleaseIndex || new URL(url).hostname === 'api.github.com';
    const step = url === regionLookup ? 'ip' : (cnb ? 'cnb' : 'github') + (index ? '-index' : '-manifest');
    calls.push(step);
    const custom = await intercept?.(step, init!.signal!);
    if (custom) return custom;
    if (step === 'ip') return new Response('loc=' + country);
    // The channels deliberately list different releases. A manifest fallback
    // must request the original tag even when the other index is behind.
    const version = index ? cnb ? '1.2.1' : '1.2.0' : url.match(/\/v([\d.]+)\//)![1];
    const binary = `VoxCue-${version}-arm64.zip`;
    if (!index) return Response.json({ version, files: [{ url: binary, size: 123, sha512: checksum }] });
    const releases = [{
      tag_name: 'v' + version, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z',
      assets: [{ name: 'latest-mac.yml', size: 300, state: 'uploaded' },
        { name: binary, size: 123, state: 'uploaded' }],
    }];
    return Response.json(cnb ? { schemaVersion: 1, releases } : releases);
  };
  const run = () => fetchInstallUpdate('macos-arm64', controller.signal, fetcher,
    ({ candidate }) => verify(candidate.version));
  return { calls, controller, verify, run };
}

afterEach(() => { vi.useRealTimers(); });

it.each([
  ['CN', 'cnb', '1.2.1'], ['US', 'github', '1.2.0'],
])('checks the current %s route once on every restart and accepts the first trusted source', async (loc, source, version) => {
  const { run, calls } = fixture(loc);
  expect(await run()).toBe(version);
  expect(await run()).toBe(version);
  const one = ['ip', source + '-index', source + '-manifest'];
  expect(calls).toEqual([...one, ...one]);
});

it.each(['CN', 'AU'])('switches channels after the %s index fails, without a second IP lookup', async loc => {
  const [primary, mirror] = loc === 'CN' ? ['cnb', 'github'] : ['github', 'cnb'];
  const { run, calls } = fixture(loc, step => {
    if (step === primary + '-index') return new Response('', { status: 503 });
  });
  expect(await run()).toBe(loc === 'CN' ? '1.2.0' : '1.2.1');
  expect(calls).toEqual(['ip', primary + '-index', mirror + '-index', mirror + '-manifest']);
});

it('uses the pinned tag when the primary signature fails and only the mirror authenticates', async () => {
  const { run, calls, verify } = fixture('CN');
  verify.mockImplementationOnce(() => { throw Error('Bad signature'); });
  expect(await run()).toBe('1.2.1');
  expect(verify.mock.calls).toEqual([['1.2.1'], ['1.2.1']]);
  expect(calls).toEqual(['ip', 'cnb-index', 'cnb-manifest', 'github-manifest']);
});

it.each(['checksum', 'signature', 'http', 'tls', 'syntax', 'unknown'])('does not treat a %s failure followed by disconnection as offline', async kind => {
  const { run, verify } = fixture('CN', step => {
    if (step === 'github-manifest') disconnected();
    if (step !== 'cnb-manifest') return;
    if (kind === 'http') return new Response('', { status: 404 });
    if (kind === 'tls') throw Error('net::ERR_CERT_DATE_INVALID');
    if (kind === 'syntax') return new Response('not a manifest');
    if (kind === 'unknown') throw Error('Unknown failure');
    if (kind === 'checksum') return Response.json({
      version: '1.2.1', files: [{ url: 'VoxCue-1.2.1-arm64.zip', size: 123, sha512: 'invalid' }],
    });
  });
  if (kind === 'signature') verify.mockImplementation(() => { throw Error('Bad signature'); });
  await expect(run()).rejects.toThrow();
  expect(verify).toHaveBeenCalledTimes(kind === 'signature' ? 1 : 0);
});

it('allows offline local verification only when both sources are unreachable', async () => {
  const { run, calls, verify } = fixture('CN', disconnected);
  expect(await run()).toBeUndefined();
  expect(calls).toEqual(['ip', 'github-index', 'cnb-index']);
  expect(verify).not.toHaveBeenCalled();
});

it('rejects a mismatched mirror size even if an additional index request would time out', async () => {
  const { run, calls, verify } = fixture('CN', step => {
    if (step === 'cnb-manifest') disconnected();
    if (step === 'github-index') return stalled();
    if (step === 'github-manifest') return Response.json({
      version: '1.2.1', files: [{ url: 'VoxCue-1.2.1-arm64.zip', size: 124, sha512: checksum }],
    });
  });
  await expect(run()).rejects.toThrow('checksum or size');
  expect(calls).toEqual(['ip', 'cnb-index', 'cnb-manifest', 'github-manifest']);
  expect(verify).not.toHaveBeenCalled();
});

it('reserves time for the mirror and ignores a late primary response that disregards cancellation', async () => {
  vi.useFakeTimers();
  const { run, calls, verify } = fixture('CN', async step => {
    if (step === 'ip') await wait(400);
    if (step === 'cnb-index') await wait(2500);
    if (step === 'github-index' || step === 'github-manifest') await wait(350);
  });
  const task = run();
  await vi.advanceTimersByTimeAsync(2880);
  expect(await task).toBe('1.2.0');
  await vi.advanceTimersByTimeAsync(1000);
  expect(calls).toEqual(['ip', 'cnb-index', 'github-index', 'github-manifest']);
  expect(verify.mock.calls).toEqual([['1.2.0']]);
});

it('caps IP lookup, both indexes, and a stalled response body at 3000ms total', async () => {
  vi.useFakeTimers();
  let cancelled = false;
  const { run, calls, verify } = fixture('US', async step => {
    if (step === 'ip' || step === 'github-index') return stalled();
    if (step === 'cnb-index') await wait(220);
    if (step === 'cnb-manifest') return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  });
  const done = vi.fn();
  const task = run().then(done);
  await vi.advanceTimersByTimeAsync(2999);
  expect(done).not.toHaveBeenCalled();
  expect(calls).toEqual(['ip', 'github-index', 'cnb-index', 'cnb-manifest']);
  await vi.advanceTimersByTimeAsync(1);
  await task;
  expect(done).toHaveBeenCalledWith(undefined);
  expect(cancelled).toBe(true);
  expect(verify).not.toHaveBeenCalled();
});

it('preserves a failed authentication when the mirror times out', async () => {
  vi.useFakeTimers();
  const { run, verify } = fixture('US', step => step === 'cnb-manifest' ? stalled() : undefined);
  verify.mockImplementation(() => { throw Error('Bad signature'); });
  const failed = expect(run()).rejects.toThrow('Bad signature');
  await vi.advanceTimersByTimeAsync(3000);
  await failed;
});

it('propagates cancellation and discards late manifest results without issuing a retry', async () => {
  vi.useFakeTimers();
  const { run, controller, calls, verify } = fixture('CN', async step => {
    if (step === 'cnb-manifest') await wait(1500);
  });
  const task = run();
  await vi.advanceTimersByTimeAsync(150);
  controller.abort(Error('Retired'));
  await expect(task).rejects.toThrow('Retired');
  await vi.advanceTimersByTimeAsync(3000);
  expect(calls).toEqual(['ip', 'cnb-index', 'cnb-manifest']);
  expect(verify).not.toHaveBeenCalled();
});
