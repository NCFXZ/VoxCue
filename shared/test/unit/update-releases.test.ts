import { describe, expect, it, vi } from 'vitest';
import {
  releaseTarget,
  latestPlatformRelease,
  releaseCandidates,
  manifestFile,
  compareVersions,
  releasePageLimit,
  type ReleaseTarget,
} from '../../../shared/electron/backend/updates/releases';
import {
  platformReleaseProvider,
  fetchPlatformUpdate,
  type ReleaseFetch,
} from '../../../shared/electron/backend/updates/provider';
import { cnbReleaseIndex, regionLookup } from '../../electron/backend/downloads';
import { validatePlatformUpdate } from '../../electron/backend/updates/cache';
import { validateHistory, verifyBlockmap, verifyMacManifest } from '../../scripts/cnb-validation.mjs';

const checksum = Buffer.alloc(64, 7).toString('base64');
function release(
  version: string,
  target: ReleaseTarget = 'windows-x64',
  extra: Record<string, unknown> = {},
) {
  const binary =
    target === 'windows-x64' ? `VoxCue-Setup-${version}-x64.exe` : `VoxCue-${version}-arm64.zip`;
  const manifest = target === 'windows-x64' ? 'latest.yml' : 'latest-mac.yml';
  return {
    draft: false,
    prerelease: false,
    published_at: '2026-10-15T01:00:00Z',
    tag_name: `${target}-v${version}`,
    assets: [
      { name: manifest, size: 350, state: 'uploaded' },
      { name: binary, size: 100, state: 'uploaded' },
      ...(target === 'windows-x64'
        ? [{ name: binary + '.blockmap', size: 10, state: 'uploaded' }]
        : []),
    ],
    ...extra,
  };
}
function manifest(version = '0.1.2', target: ReleaseTarget = 'windows-x64') {
  return {
    version,
    files: [
      {
        url:
          target === 'windows-x64'
            ? `VoxCue-Setup-${version}-x64.exe`
            : `VoxCue-${version}-arm64.zip`,
        size: 100,
        sha512: checksum,
      },
    ],
  };
}
function provider(
  target: ReleaseTarget,
  fetcher: ReleaseFetch,
  controller = new AbortController(),
) {
  const Provider = platformReleaseProvider(target, controller.signal, (input, init) =>
    String(input) === regionLookup ? Promise.resolve(new Response('loc=GB\n')) : fetcher(input, init));
  return {
    controller,
    instance: new Provider({}, {} as any, {
      platform: target === 'windows-x64' ? 'win32' : 'darwin',
      executor: {} as any,
      isUseMultipleRangeRequest: false,
    }),
  };
}

describe('按平台独立选择正式更新', () => {
  it('rejects a mirrored Mac ZIP with an invalid release signature on either publisher host', async () => {
    const [candidate] = releaseCandidates([release('1.3.3', 'macos-arm64')], 'macos-arm64');
    const info = manifest('1.3.3', 'macos-arm64');
    Object.assign(info.files[0], { edSignature: checksum, voxcueSignature: checksum });
    await expect(verifyMacManifest(candidate, info)).rejects.toThrow('Untrusted Mac update manifest');
  });
  it.each(['mislabeled', 'mixed platforms'])('rejects %s CNB version history', mode => {
    const entry = release('1.3.3', 'windows-x64', { tag_name: mode === 'mislabeled' ? 'v1.3.4' : 'v1.3.3' });
    if (mode === 'mixed platforms') entry.assets.push(...release('1.3.4', 'macos-arm64').assets);
    expect(() => validateHistory({ schemaVersion: 1, releases: [entry] }, releaseCandidates, compareVersions)).toThrow('version');
  });
  it.each(['windows-x64', 'macos-arm64'] as const)('rejects a withdrawn %s build without changing the other CNB history', target => {
    const published = [release('1.3.3'), release('1.5.6', 'macos-arm64')];
    const index = { schemaVersion: 1, releases: [...published, release('1.3.2', target, { tag_name: 'v1.3.2' })] };
    const before = structuredClone(index);
    expect(() => validateHistory(index, releaseCandidates, compareVersions)).toThrow('1.3.3');
    expect(index).toEqual(before);
    expect(validateHistory({ ...index, releases: published }, releaseCandidates, compareVersions)).toHaveLength(1);
  });
  it('pins historical blockmaps to the release digest even if both mirrors agree on wrong bytes', async () => {
    const entry = release('1.3.3');
    const asset = entry.assets[2];
    const published = async () => ({ ...entry, assets: [{ ...asset, digest: 'sha256:' + '1'.repeat(64) }] });
    await expect(verifyBlockmap(asset, async () => new Response('0123456789'), published))
      .rejects.toThrow('published digest');
  });
  it('preserves only complete history and requires both copies of an older blockmap', async () => {
    const index = { schemaVersion: 1, releases: [release('1.3.3'), release('1.3.5', 'macos-arm64')] };
    const [prior] = validateHistory(index, releaseCandidates, compareVersions);
    expect(prior.tag).toBe('windows-x64-v1.3.3');
    await verifyBlockmap(prior.asset, async () => new Response('0123456789'));
    await expect(verifyBlockmap(prior.asset, async (source: string) =>
      new Response(source === 'github' ? '0123456789' : '9876543210'))).rejects.toThrow('differs');
    for (const releases of [[], [index.releases[0], index.releases[0]],
      [{ ...index.releases[0], assets: index.releases[0].assets.slice(0, 2) }]])
      expect(() => validateHistory({ ...index, releases }, releaseCandidates, compareVersions)).toThrow();
  });
  it('大陆通过公开索引发现未来新版，按平台筛选且全部下载继续走 CNB', async () => {
    const requests: string[] = [];
    const fetcher: ReleaseFetch = async (input, init) => {
      const url = String(input);
      requests.push(url);
      expect(init?.credentials).toBe('omit');
      if (url === regionLookup) return new Response('colo=LHR\nloc=CN\n');
      if (url === cnbReleaseIndex) return new Response(JSON.stringify({ schemaVersion: 1, releases: [
        release('1.3.3'), release('1.3.10'), release('2.0.0', 'macos-arm64'),
        release('3.0.0', 'windows-x64', { prerelease: true }),
        release('4.0.0', 'windows-x64', { assets: [] }),
      ] }));
      expect(url).toBe('https://cnb.cool/voxcue-release/voxcue-release/-/releases/download/windows-x64-v1.3.10/latest.yml');
      return new Response(JSON.stringify(manifest('1.3.10')));
    };
    const Provider = platformReleaseProvider('windows-x64', new AbortController().signal, fetcher);
    const instance = new Provider({}, {} as any, { executor: {} as any, platform: 'win32', isUseMultipleRangeRequest: false });
    const remote = await instance.getLatestVersion();
    const cached = validatePlatformUpdate(JSON.parse(JSON.stringify(remote)), 'windows-x64');
    expect(cached.version).toBe('1.3.10');
    expect(cached.selectedRelease.source).toBe('cnb');
    expect(instance.resolveFiles(cached)[0].url.href).toBe(
      'https://cnb.cool/voxcue-release/voxcue-release/-/releases/download/windows-x64-v1.3.10/VoxCue-Setup-1.3.10-x64.exe');
    expect(requests).toHaveLength(3);
    expect(requests.some(url => /api\.cnb|github/.test(url))).toBe(false);
    expect(() => validatePlatformUpdate({ ...cached, selectedRelease: { ...cached.selectedRelease, source: 'https://evil.test' } }, 'windows-x64')).toThrow('download source');
  });
  it.each(['CN', 'GB'])('地区 %s 的更新索引失败后改用另一源，只检测一次地区', async country => {
    const requests: string[] = [];
    const remote = await fetchPlatformUpdate('windows-x64', new AbortController().signal, async input => {
      const url = String(input);
      requests.push(url);
      if (url === regionLookup) return new Response(`loc=${country}`);
      if (url === cnbReleaseIndex || new URL(url).hostname === 'api.github.com') {
        const cnb = url === cnbReleaseIndex;
        if (cnb === (country === 'CN')) return new Response('', { status: 503 });
        const releases = [release('1.3.3')];
        return Response.json(cnb ? { schemaVersion: 1, releases } : releases);
      }
      return Response.json(manifest('1.3.3'));
    });
    expect(remote.candidate.version).toBe('1.3.3');
    expect(remote.candidate.source ?? 'github').toBe(country === 'CN' ? 'github' : 'cnb');
    expect(requests).toHaveLength(4);
    expect(requests.filter(url => url === regionLookup)).toHaveLength(1);
  });
  it('同版本的清单无法验证时从镜像重试，并沿用已选版本和文件', async () => {
    const requests: string[] = [];
    const remote = await fetchPlatformUpdate('windows-x64', new AbortController().signal, async input => {
      const url = String(input);
      requests.push(url);
      if (url === regionLookup) return new Response('loc=CN');
      if (url === cnbReleaseIndex) return Response.json({ schemaVersion: 1, releases: [release('1.3.3')] });
      return Response.json(manifest(new URL(url).hostname === 'cnb.cool' ? '1.3.2' : '1.3.3'));
    });
    expect(remote.candidate.version).toBe('1.3.3');
    expect(requests).toEqual([
      regionLookup, cnbReleaseIndex,
      'https://cnb.cool/voxcue-release/voxcue-release/-/releases/download/windows-x64-v1.3.3/latest.yml',
      'https://github.com/NCPub/VoxCue-release/releases/download/windows-x64-v1.3.3/latest.yml',
    ]);
  });
  it.each(['windows-x64', 'macos-arm64'] as const)('rechecks a bad primary size only for the same %s mirror release', async target => {
    const original = release('1.3.3', target);
    original.assets[1].size++;
    let alternate = release('1.3.3', target);
    const get = () => fetchPlatformUpdate(target, new AbortController().signal, async input => {
      const url = String(input);
      if (url === regionLookup) return new Response('loc=CN');
      if (url === cnbReleaseIndex) return Response.json({ schemaVersion: 1, releases: [original] });
      if (new URL(url).hostname === 'api.github.com') return Response.json([release('1.5.0', target), alternate]);
      return Response.json(manifest('1.3.3', target));
    });
    expect((await get()).candidate.binary.size).toBe(100);
    alternate = release('1.3.2', target);
    await expect(get()).rejects.toThrow('Mirror release changed');
  });
  it('retains a valid full ZIP when optional delta repair cannot load a mirror index', async () => {
    const primary = release('1.3.3', 'macos-arm64');
    const url = primary.assets[1].name + '.delta.json';
    primary.assets.push({ name: url, size: 35, state: 'uploaded' });
    const result = await fetchPlatformUpdate('macos-arm64', new AbortController().signal, async input => {
      const address = String(input);
      if (address === regionLookup) return new Response('loc=GB');
      if (new URL(address).hostname === 'api.github.com') return Response.json([primary]);
      if (address === cnbReleaseIndex || new URL(address).hostname === 'github.com')
        return new Response('', { status: 503 });
      const info = manifest('1.3.3', 'macos-arm64');
      return Response.json({ ...info, files: [{ ...info.files[0], delta: { url, size: 38 } }] });
    });
    expect(result.selected).toMatchObject({ url: primary.assets[1].name, size: 100, sha512: checksum });
    expect(result.candidate.source).toBe('cnb');
  });
  it('uses the mirror delta descriptor if the primary index has a stale Mac plan size', async () => {
    const primary = release('1.3.3', 'macos-arm64');
    const url = primary.assets[1].name + '.delta.json';
    primary.assets.push({ name: url, size: 35, state: 'uploaded' });
    const mirror = release('1.3.3', 'macos-arm64');
    mirror.assets.push({ name: url, size: 38, state: 'uploaded' });
    const result = await fetchPlatformUpdate('macos-arm64', new AbortController().signal, async input => {
      const address = String(input);
      if (address === regionLookup) return new Response('loc=GB');
      if (address === cnbReleaseIndex) return Response.json({ schemaVersion: 1, releases: [mirror] });
      if (new URL(address).hostname === 'api.github.com') return Response.json([primary]);
      if (new URL(address).hostname === 'github.com') return new Response('', { status: 503 });
      const info = manifest('1.3.3', 'macos-arm64');
      return Response.json({ ...info, files: [{ ...info.files[0], delta: { url, size: 38 } }] });
    });
    expect(result.candidate).toMatchObject({ version: '1.3.3', source: 'cnb', delta: { name: url, size: 38 } });
  });
  it('仅支持Windows x64与Mac原生arm64，拒绝Intel Mac/其他架构', () => {
    expect(releaseTarget('win32', 'x64')).toBe('windows-x64');
    expect(releaseTarget('darwin', 'arm64')).toBe('macos-arm64');
    for (const pair of [
      ['darwin', 'x64'],
      ['win32', 'arm64'],
      ['linux', 'arm64'],
    ])
      expect(releaseTarget(...(pair as [string, string]))).toBeUndefined();
  });
  it('忽略统一Latest、时间及列表顺序，数字排序并分别选择不同平台版本', async () => {
    const page = [
      release('9.0.0', 'macos-arm64', { name: 'Latest' }),
      release('0.1.9'),
      release('0.1.10', 'windows-x64', { published_at: '2025-01-01T00:00:00Z' }),
      release('0.1.8', 'windows-x64', { published_at: '2027-01-01T00:00:00Z' }),
    ];
    expect((await latestPlatformRelease('windows-x64', async () => page)).version).toBe('0.1.10');
    expect((await latestPlatformRelease('macos-arm64', async () => page)).version).toBe('9.0.0');
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1);
  });
  it('草稿、预发布、未发布、残缺上传、其他产品与Intel/Universal Mac包不候选', () => {
    const valid = release('0.1.2');
    const cases = [
      release('99.0.0', 'windows-x64', { draft: true }),
      release('99.0.1', 'windows-x64', { prerelease: true }),
      release('99.0.2', 'windows-x64', { published_at: null }),
      release('99.0.3-beta.1'),
      { ...valid, assets: valid.assets.slice(1) },
      { ...valid, assets: valid.assets.slice(0, 2) },
      { ...valid, assets: valid.assets.map((asset) => ({ ...asset, state: 'new' })) },
      {
        ...valid,
        assets: valid.assets.map((asset) => ({
          ...asset,
          name: asset.name.replace('VoxCue', 'Other'),
        })),
      },
      release('0.1.2', 'macos-arm64'),
    ];
    expect(releaseCandidates(cases, 'windows-x64')).toEqual([]);
    const mac = release('0.1.2', 'macos-arm64');
    for (const arch of ['x64', 'universal'])
      expect(
        releaseCandidates(
          [
            {
              ...mac,
              assets: mac.assets.map((asset) => ({
                ...asset,
                name: asset.name.replace('arm64', arch),
              })),
            },
          ],
          'macos-arm64',
        ),
      ).toEqual([]);
  });
  it('分页扫描不漏后续更高版本；分页失败或上限不伪称旧版最新', async () => {
    const read = vi.fn(async (page: number) =>
      page === 1 ? Array.from({ length: 100 }, () => release('0.1.2')) : [release('0.2.0')],
    );
    expect((await latestPlatformRelease('windows-x64', read)).version).toBe('0.2.0');
    expect(read.mock.calls).toEqual([[1], [2]]);
    await expect(
      latestPlatformRelease('windows-x64', async (page) => {
        if (page === 2) throw Error('rate limited');
        return Array.from({ length: 100 }, () => release('0.1.2'));
      }),
    ).rejects.toThrow('rate limited');
    const full = vi.fn(async () => Array.from({ length: 100 }, () => release('0.1.2')));
    await expect(latestPlatformRelease('windows-x64', full)).rejects.toThrow('pagination limit');
    expect(full).toHaveBeenCalledTimes(releasePageLimit);
  });
  it('没有当前平台正式包或索引结构损坏时明确失败', async () => {
    await expect(
      latestPlatformRelease('windows-x64', async () => [release('0.1.2', 'macos-arm64')]),
    ).rejects.toThrow('No complete stable release');
    expect(() => releaseCandidates({ releases: [] }, 'windows-x64')).toThrow();
    expect(() => compareVersions('1.2.3-beta.1', '1.2.3')).toThrow();
    expect(() => compareVersions('01.2.3', '1.2.3')).toThrow();
  });
  it('清单版本、架构文件、摘要与大小必须对应所选发行；额外URL/安装包字段不投影', () => {
    const candidate = releaseCandidates([release('0.1.2')], 'windows-x64')[0];
    const info = manifest();
    expect(
      manifestFile(
        { ...info, packages: { x64: { path: 'https://evil.test/payload' } } },
        candidate,
      ),
    ).toEqual({ ...info.files[0], minimumSystemVersion: undefined });
    for (const bad of [
      { ...info, version: '0.1.3' },
      { ...info, files: [{ ...info.files[0], url: 'https://evil.test/update.exe' }] },
      { ...info, files: [{ ...info.files[0], url: '../' + info.files[0].url }] },
      { ...info, files: [{ ...info.files[0], url: info.files[0].url.replace('x64', 'arm64') }] },
      { ...info, files: [{ ...info.files[0], sha512: 'invalid' }] },
      { ...info, files: [{ ...info.files[0], size: 101 }] },
      { ...info, files: [info.files[0], info.files[0]] },
    ])
      expect(() => manifestFile(bad, candidate)).toThrow();
  });
  it.each(['windows-x64', 'macos-arm64'] as const)(
    '%s 使用真实YAML解析/Provider接口且不访问Latest端点',
    async (target) => {
      const requests: string[] = [];
      const fetcher: ReleaseFetch = async (input, init) => {
        const url = new URL(String(input));
        requests.push(url.href);
        expect(init?.credentials).toBe('omit');
        if (url.hostname === 'api.github.com')
          return new Response(
            JSON.stringify([
              release('9.9.9', target === 'windows-x64' ? 'macos-arm64' : 'windows-x64'),
              release('0.1.2', target),
            ]),
          );
        return new Response(
          JSON.stringify({
            ...manifest('0.1.2', target),
            packages: { x64: { path: 'https://evil.test/other' } },
          }),
        );
      };
      const { instance } = provider(target, fetcher);
      const info = await instance.getLatestVersion();
      expect(info.version).toBe('0.1.2');
      expect(info).not.toHaveProperty('packages');
      const files = instance.resolveFiles(info);
      expect(files).toHaveLength(1);
      expect(files[0].url.href).toBe(
        `https://github.com/NCPub/VoxCue-release/releases/download/${target}-v0.1.2/${info.files[0].url}`,
      );
      expect(requests).toEqual([
        'https://api.github.com/repos/NCPub/VoxCue-release/releases?per_page=100&page=1',
        `https://github.com/NCPub/VoxCue-release/releases/download/${target}-v0.1.2/${target === 'windows-x64' ? 'latest.yml' : 'latest-mac.yml'}`,
      ]);
      expect(requests.some((url) => url.endsWith('/latest') || url.includes('.atom'))).toBe(false);
    },
  );
  it('最新版清单损坏不回退旧版；HTTP失败和超限响应均拒绝', async () => {
    const pages = JSON.stringify([release('0.1.2'), release('0.1.3')]);
    for (const response of [
      () => new Response(JSON.stringify(manifest('0.1.2'))),
      () => new Response('rate limited', { status: 403 }),
      () => new Response('x'.repeat(128 * 1024 + 1)),
    ]) {
      const { instance } = provider('windows-x64', async (input) =>
        new URL(String(input)).hostname === 'api.github.com' ? new Response(pages) : response(),
      );
      await expect(instance.getLatestVersion()).rejects.toThrow();
    }
  });
  it('退出取消挂起的清单读取，迟到数据不得返回成功', async () => {
    let manifestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      manifestStarted = resolve;
    });
    const cancelled = vi.fn();
    const requests: string[] = [];
    const fixture = provider('windows-x64', async (input) => {
      requests.push(String(input));
      if (new URL(String(input)).hostname === 'api.github.com')
        return new Response(JSON.stringify([release('0.1.2')]));
      manifestStarted();
      return new Response(new ReadableStream({ cancel: cancelled }));
    });
    const pending = fixture.instance.getLatestVersion();
    await started;
    await vi.waitFor(() => expect(cancelled).not.toHaveBeenCalled());
    fixture.controller.abort();
    await expect(pending).rejects.toThrow();
    expect(cancelled).toHaveBeenCalled();
    expect(requests).toHaveLength(2);
  });
  it.each(['http', 'size'] as const)('拒绝 %s 响应不等待永不完成的传输取消', async (failure) => {
    const cancelled = vi.fn(() => new Promise<void>(() => {}));
    const bodies: ReadableStream[] = [];
    const response = () => {
      const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (failure === 'size') controller.enqueue(new Uint8Array(128 * 1024 + 1));
          },
          cancel: cancelled,
      });
      bodies.push(body);
      return new Response(body, { status: failure === 'http' ? 403 : 200 });
    };
    const fixture = provider('windows-x64', async (input) =>
      new URL(String(input)).hostname === 'api.github.com'
        ? new Response(JSON.stringify([release('0.1.2')]))
        : response(),
    );
    await expect(fixture.instance.getLatestVersion()).rejects.toThrow(
      failure === 'http' ? 'Release request failed' : 'exceeded size limit',
    );
    expect(cancelled).toHaveBeenCalledTimes(2);
    expect(bodies.every(body => !body.locked)).toBe(true);
  });
});
