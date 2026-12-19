import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { electron, testRoot } from '../../../shared/test/scripts/test-workspace.mjs';

assert.equal(process.platform, 'win32');
const root = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(import.meta.url);
const updaterRequire = createRequire(require.resolve('electron-updater/package.json'));
const yaml = updaterRequire('js-yaml');
const { computeOperations, OperationKind } = updaterRequire('./out/differentialDownloader/downloadPlanBuilder.js');
const { signedWindowsUpdate } = require(root + '/dist-electron/shared/electron/backend/updates/windowsManifest.js');
const publicKey = JSON.parse(await readFile(path.join(root, 'update-public-key.json'), 'utf8')).publicKey;
const mirrorArgument = process.argv.find(arg => arg.startsWith('--mirror-base='))?.slice(14);
const mirror = mirrorArgument ? new URL(mirrorArgument) : undefined;
if (mirror) assert.ok(mirror.protocol === 'https:' && !mirror.username && !mirror.password &&
  !mirror.search && !mirror.hash && mirror.pathname.endsWith('/'), 'Mirror base must be a public HTTPS directory');
const mirrorCase = process.argv.find(arg => arg.startsWith('--mirror-case='))?.slice('--mirror-case='.length);
if (mirrorCase !== undefined)
  assert.ok(mirror && ['incremental', 'missing-old-blockmap'].includes(mirrorCase),
    'A public mirror case requires --mirror-base and an expected download path');
const mirrorSource = mirror?.origin === 'https://github.com' ? 'github' : 'cnb';
async function hash(file) {
  const value = createHash('sha512');
  for await (const chunk of createReadStream(file)) value.update(chunk);
  return value.digest('base64');
}
async function release(option) {
  const value = process.argv.find(arg => arg.startsWith(option + '='))?.slice(option.length + 1);
  assert.ok(value, `Required: ${option}=<existing release directory>`);
  const directory = path.resolve(value);
  const manifest = await readFile(path.join(directory, 'latest.yml'));
  const metadata = yaml.load(manifest.toString());
  const name = `VoxCue-Setup-${metadata.version}-x64.exe`;
  assert.equal(metadata.path, name);
  const binary = path.join(directory, name);
  const size = (await stat(binary)).size;
  const candidate = { version: metadata.version, tag: 'v' + metadata.version,
    manifest: 'latest.yml', binary: { name, size }, publishedAt: Date.parse(metadata.releaseDate) };
  const authenticated = signedWindowsUpdate(metadata, candidate, publicKey);
  assert.equal(await hash(binary), authenticated.sha512, 'Released installer SHA512 must match its signed manifest');
  const map = await readFile(binary + '.blockmap');
  return { directory, name, binary, size, manifest, metadata, candidate, map,
    blocks: JSON.parse(gunzipSync(map).toString()) };
}
const from = await release('--from-release');
const to = await release('--to-release');
const probeBytes = 1024 ** 2;
const probesExpected = to.size >= 16 * 1024 ** 2;
const operations = computeOperations(from.blocks, to.blocks, { info() {}, warn() {} });
const changed = operations.filter(operation => operation.kind === OperationKind.DOWNLOAD);
const changedBytes = changed.reduce((sum, operation) => sum + operation.end - operation.start, 0);
assert.ok(changedBytes > 0 && changedBytes < to.size, 'This release pair must have both changed and reusable blocks');
console.log(JSON.stringify({ authenticatedReleases: [from.metadata.version, to.metadata.version],
  fullBytes: to.size, expectedChangedBytes: changedBytes, expectedRangeRequests: changed.length }));

let mode, checkSource, preferred, downloadSource, counts, injectedCorruption = false;
const probes = new Map();
const allResults = [];
const testsFailover = () => mode === 'failover-full' || mode === 'failover-after-delta';
const skipsBaseline = () => mode === 'missing-base' || mode === 'failover-full';
async function proxyMirror(response, source, name, range) {
  const url = new URL(encodeURIComponent(source.candidate.tag) + '/' + encodeURIComponent(name), mirror);
  try {
    const upstream = await fetch(url, { credentials: 'omit',
      headers: { 'Accept-Encoding': 'identity', ...(range && { Range: range }) },
      signal: AbortSignal.timeout(300000) });
    if (name === source.name + '.blockmap') {
      if (mode === 'missing-old-blockmap' && source === from) {
        counts.upstreamOldBlockmapStatus = upstream.status;
        if (upstream.status === 404) counts.missingBlockmapVersion = source.metadata.version;
      }
      if (upstream.status === 200) {
        const chunks = [];
        let size = 0;
        for await (const chunk of upstream.body) {
          size += chunk.length;
          assert.ok(size <= source.map.length, 'Public blockmap is larger than the release artifact');
          chunks.push(chunk);
        }
        const actual = Buffer.concat(chunks);
        assert.ok(actual.equals(source.map), 'Public blockmap differs from the release artifact');
        counts.blockmapBytes += actual.length;
        response.writeHead(200, { 'Content-Length': actual.length }).end(actual);
        return;
      }
    }
    if (range && upstream.status !== 206) {
      await upstream.body?.cancel();
      response.writeHead(416).end();
      console.error('Mirror rejected Range: HTTP ' + upstream.status);
      return;
    }
    const headers = {};
    for (const name of ['content-length', 'content-range', 'content-type', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    response.writeHead(upstream.status, headers);
    if (!upstream.body) { response.end(); return; }
    const stream = Readable.fromWeb(upstream.body);
    let bytes = 0, checkpoint = 0;
    stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes - checkpoint >= 32 * 1024 ** 2) {
        checkpoint = bytes;
        console.log(JSON.stringify({ mirrorProgress: mode, file: name, bytes }));
      }
    });
    stream.on('error', error => response.destroy(error));
    response.on('close', () => stream.destroy());
    stream.pipe(response);
  } catch (error) {
    if (!response.headersSent) response.writeHead(502);
    response.end('Mirror transport failed');
    console.error('Mirror transport failed: ' + error.message);
  }
}
const server = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
  response.on('error', () => {});
  if (pathname === '/cdn-cgi/trace') {
    const stage = searchParams.get('stage');
    assert.ok(stage === 'check' || stage === 'download');
    counts.region[stage]++;
    const source = stage === 'check' ? checkSource : preferred;
    response.end(source === 'cnb' ? 'loc=CN\n' : 'loc=GB\n');
    return;
  }
  if (pathname === '/repos/NCPub/VoxCue-release/releases' ||
      pathname === '/voxcue-release/voxcue-release/-/git/raw/main/releases.json') {
    assert.equal(pathname.includes('releases.json'), checkSource === 'cnb', 'Selected country must select its own version feed');
    counts.releases++;
    const asset = (name, size) => ({ name, size, state: 'uploaded' });
    const releases = [{
      draft: false, prerelease: false, tag_name: to.candidate.tag,
      published_at: new Date(to.candidate.publishedAt).toISOString(), assets: [
        asset('latest.yml', to.manifest.length), asset(to.name, to.size), asset(to.name + '.blockmap', to.map.length),
      ],
    }];
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(
      checkSource === 'cnb' ? { schemaVersion: 1, releases } : releases));
    return;
  }
  const match = /^\/(?:NCPub\/VoxCue-release\/releases|voxcue-release\/voxcue-release\/-\/releases)\/download\/([^/]+)\/([^/]+)$/.exec(pathname);
  const assetSource = pathname.startsWith('/voxcue-release/') ? 'cnb' : 'github';
  const source = [from, to].find(item => item.candidate.tag === match?.[1]);
  if (!source) { response.writeHead(404).end(); return; }
  if (searchParams.has('probe')) {
    assert.ok(probesExpected && source === to && match[2] === to.name);
    assert.equal(request.headers.range, `bytes=0-${probeBytes - 1}`);
    assert.equal(probes.has(assetSource), false, 'Only one probe per source and transfer');
    probes.set(assetSource, response);
    counts.probeSources.push(assetSource);
    if (probes.size < 2) return;
    // Two unavailable probes force the changed-egress case to rely on its
    // fresh region lookup. Otherwise only the expected winner supplies bytes.
    for (const [endpoint, peer] of probes) {
      if (checkSource !== preferred || endpoint !== downloadSource) { peer.writeHead(503).end(); continue; }
      counts.probeBytes += probeBytes;
      peer.writeHead(206, { 'Content-Range': `bytes 0-${probeBytes - 1}/${to.size}`, 'Content-Length': probeBytes });
      createReadStream(to.binary, { start: 0, end: probeBytes - 1 }).pipe(peer);
    }
    return;
  }
  if (match[2] === 'latest.yml') assert.equal(assetSource, checkSource);
  else if (assetSource !== downloadSource)
    assert.ok(testsFailover() && counts.fullSources.length === 1,
      'The alternate source must wait for the primary full transfer to fail');
  if (match[2] === 'latest.yml') {
    counts.manifests++;
    if (mirror) void proxyMirror(response, source, match[2]);
    else response.writeHead(200, { 'Content-Length': source.manifest.length }).end(source.manifest);
  } else if (match[2] === source.name + '.blockmap') {
    counts.blockmaps++;
    if (mirror) void proxyMirror(response, source, match[2]);
    else if ((mode === 'missing-blockmap' && source === to) ||
        (mode === 'missing-old-blockmap' && source === from)) {
      counts.missingBlockmapVersion = source.metadata.version;
      response.writeHead(404).end();
    } else {
      counts.blockmapBytes += source.map.length;
      response.writeHead(200, { 'Content-Length': source.map.length }).end(source.map);
    }
  } else if (source === to && match[2] === to.name) {
    const range = request.headers.range;
    if (range) {
      counts.rangeRequests++;
      assert.match(range, /^bytes=\d+-\d+$/, 'Production provider uses single-range requests');
      if (mode === 'range-failure' || mode === 'failover-after-delta') {
        response.writeHead(416).end();
        return;
      }
      const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(first), end = Number(last);
      assert.ok(start <= end && end < to.size);
      counts.rangeBytes += end - start + 1;
      if (mirror) { void proxyMirror(response, source, match[2], range); return; }
      response.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${to.size}`,
        'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes' });
      const stream = createReadStream(to.binary, { start, end });
      if (mode === 'corrupt-range' && !injectedCorruption) {
        injectedCorruption = true;
        let firstChunk = true;
        stream.on('data', chunk => {
          if (firstChunk) { chunk[0] ^= 0xff; firstChunk = false; }
        });
      }
      stream.on('error', error => response.destroy(error));
      response.on('close', () => stream.destroy());
      stream.pipe(response);
    } else {
      counts.fullSources.push(assetSource);
      if (testsFailover() && assetSource === downloadSource) {
        response.writeHead(503).end();
        return;
      }
      counts.fullBytes += to.size;
      if (mirror) { void proxyMirror(response, source, match[2]); return; }
      response.writeHead(200, { 'Content-Length': to.size, 'Accept-Ranges': 'bytes' });
      const stream = createReadStream(to.binary);
      stream.on('error', error => response.destroy(error));
      response.on('close', () => stream.destroy());
      stream.pipe(response);
    }
  } else response.writeHead(404).end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const profile = path.join(testRoot, 'profile');
await mkdir(profile);
const fixture = path.join(testRoot, 'main.cjs');
await writeFile(fixture, 'const {app}=require("electron");app.whenReady();');
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir|userprofile|home|appdata|localappdata|lang|lc_all|sessionname)$/i.test(name)));
let app;
try {
  app = await electron.launch({ args: [fixture], env: { ...env, COPILOT_TEST_USER_DATA: profile,
    VITE_DEV_SERVER_URL: '', VOXCUE_ACCOUNT_API: '', VOXCUE_TEST_LOOPBACK_PORT: String(port) } });
  await app.evaluate(async ({ app, net }, { root, port, version, publicKey, deadline }) => {
    await app.whenReady();
    const require = process.getBuiltinModule('module').createRequire(root + '/package.json');
    const { NsisUpdater } = require('electron-updater');
    const { configurePlatformUpdates } = require(root + '/dist-electron/shared/electron/backend/updates/driver.js');
    const { UpdateService } = require(root + '/dist-electron/shared/electron/backend/updates/service.js');
    const { signedWindowsUpdate, validateSignedWindowsUpdate } = require(root + '/dist-electron/shared/electron/backend/updates/windowsManifest.js');
    app.getVersion = () => version;
    const session = new NsisUpdater().netSession;
    const fetch = session.fetch.bind(session);
    function localUrl(input) {
      const url = new URL(String(input));
      if (!((url.origin === 'https://api.github.com' && url.pathname === '/repos/NCPub/VoxCue-release/releases') ||
        (url.origin === 'https://github.com' && url.pathname.startsWith('/NCPub/VoxCue-release/releases/download/')) ||
        (url.origin === 'https://cnb.cool' && (url.pathname.startsWith('/voxcue-release/voxcue-release/-/releases/download/') ||
          url.pathname === '/voxcue-release/voxcue-release/-/git/raw/main/releases.json')) ||
        url.href === 'https://www.cloudflare-cn.com/cdn-cgi/trace'))
        throw Error('Unexpected update request: ' + url.href);
      return new URL(url.pathname + url.search, 'http://127.0.0.1:' + port);
    }
    let stage, firstFull;
    session.fetch = (input, init) => {
      const url = localUrl(input);
      if (url.pathname === '/cdn-cgi/trace') url.searchParams.set('stage', stage);
      // Only the selection requests use fetch for a zero-based prefix.
      // NSIS ranges use httpExecutor even when they start at byte zero.
      const range = new Headers(init?.headers).get('range');
      if (range?.startsWith('bytes=0-')) url.searchParams.set('probe', '1');
      if (!range && url.pathname.endsWith('.exe') && !firstFull) {
        const { phase, progress } = globalThis.activeDifferentialUpdates.state();
        firstFull = { phase, progress };
      }
      return fetch(url.href, init);
    };
    globalThis.runDifferentialCase = async directory => {
      const fs = require('node:fs');
      const path = require('node:path');
      const updater = new NsisUpdater();
      const config = path.join(directory, 'app-update.yml');
      fs.writeFileSync(config, JSON.stringify({ updaterCacheDirName: 'cache' }));
      Object.defineProperty(updater.app, 'baseCachePath', { value: directory });
      updater.updateConfigPath = config;
      updater.forceDevUpdateConfig = true;
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = false;
      if (updater.disableDifferentialDownload !== false) throw Error('Differential downloads must remain enabled');
      const createRequest = updater.httpExecutor.createRequest.bind(updater.httpExecutor);
      // Rewrite only the transport destination. Keep the stock block planner,
      // Range handling, assembler, SHA512 verifier and full-download fallback.
      updater.httpExecutor.createRequest = (options, callback) => {
        const url = localUrl(`${options.protocol}//${options.hostname}${options.path}`);
        return createRequest({ ...options, protocol: url.protocol, hostname: url.hostname,
          port: url.port, path: url.pathname + url.search }, callback);
      };
      let installAttempts = 0;
      updater.quitAndInstall = updater.doInstall = () => { installAttempts++; throw Error('This download-only test forbids installation'); };
      const driver = configurePlatformUpdates(updater, 'windows-x64', undefined, {
        cacheDirectory: path.join(directory, 'release-state'),
        mapInfo: (candidate, metadata) => signedWindowsUpdate(metadata, candidate, publicKey),
        validate: (info, target) => validateSignedWindowsUpdate(info, target, publicKey),
      });
      const messages = [];
      updater.logger = { info() {}, warn() {}, debug: null, error: message => messages.push(String(message)) };
      const delivery = [];
      let deltaPeak = 0;
      firstFull = undefined;
      const updates = new UpdateService({ currentVersion: version, autoDownload: false, driver,
        captureOperations: () => ({ record: event => { if (event.type === 'update_delivery') delivery.push(event); } }),
        isInterviewActive: () => false, prepareInstall: async () => { throw Error('Installation forbidden'); },
        emit(state) {
          if (!firstFull && state.phase === 'downloading') deltaPeak = Math.max(deltaPeak, state.progress);
        } });
      globalThis.activeDifferentialUpdates = updates;
      const timer = setTimeout(() => void updates.dispose(), deadline);
      try {
        stage = 'check';
        await updates.start();
        stage = 'download';
        const state = await updates.download();
        return { state, installer: updater.installerPath, messages, installAttempts, delivery, deltaPeak, firstFull,
          autoInstall: updater.autoInstallOnAppQuit, differentialDisabled: updater.disableDifferentialDownload };
      } finally {
        clearTimeout(timer);
        await updates.dispose();
        globalThis.activeDifferentialUpdates = undefined;
      }
    };
    for (const attempt of [() => fetch('https://example.invalid'),
      () => net.request('http://127.0.0.1:' + (port === 65535 ? 65534 : port + 1))]) {
      try { await attempt(); throw Error('Transport isolation was bypassed'); }
      catch (error) { if (!/Offline desktop regression forbids network access/.test(error.message)) throw error; }
    }
  }, { root, port, version: from.metadata.version, publicKey, deadline: mirror ? 600000 : 60000 });

  const cases = mirror ? (mirrorCase ? [mirrorCase] : ['incremental', 'range-failure']).map(mode => [mirrorSource, mode]) : [
    ['github', 'incremental'], ['github', 'missing-old-blockmap'], ['github', 'failover-full'],
    ...['incremental', 'missing-base', 'corrupt-base', 'missing-blockmap', 'missing-old-blockmap', 'range-failure', 'corrupt-range', 'failover-after-delta'].map(mode => ['cnb', mode])];
  for ([downloadSource, mode] of cases) {
    // Exercise a changed egress between actions, and a failed preferred probe
    // separately. Neither can change the release authenticated by the check.
    preferred = probesExpected && mode === 'missing-base' ? 'github' : downloadSource;
    checkSource = !mirror && mode === 'incremental' && downloadSource === 'cnb' ? 'github' : preferred;
    probes.clear();
    counts = { region: { check: 0, download: 0 }, probeSources: [], probeBytes: 0,
      releases: 0, manifests: 0, blockmaps: 0, blockmapBytes: 0,
      rangeRequests: 0, rangeBytes: 0, fullSources: [], fullBytes: 0 };
    injectedCorruption = false;
    const directory = path.join(testRoot, '更新 cache e\u0301', downloadSource + '-' + mode);
    await mkdir(path.join(directory, 'cache'), { recursive: true });
    const baseline = path.join(directory, 'cache/installer.exe');
    if (!skipsBaseline()) await copyFile(from.binary, baseline);
    if (mode === 'corrupt-base') {
      const offset = operations.find(operation => operation.kind === OperationKind.COPY).start;
      const file = await open(baseline, 'r+');
      try {
        const byte = Buffer.alloc(1);
        assert.equal((await file.read(byte, 0, 1, offset)).bytesRead, 1);
        byte[0] ^= 0xff;
        assert.equal((await file.write(byte, 0, 1, offset)).bytesWritten, 1);
        injectedCorruption = true;
      } finally { await file.close(); }
    }
    const preserved = !mirror && downloadSource === 'cnb' && mode === 'incremental'
      ? path.join(directory, 'cache/pending', 'temp-' + to.name) : undefined;
    if (preserved) {
      await mkdir(path.dirname(preserved));
      await writeFile(preserved, 'synthetic pre-existing file');
    }
    const result = await app.evaluate((_electron, directory) => globalThis.runDifferentialCase(directory), directory);
    assert.equal(result.state.phase, 'downloaded', JSON.stringify(result));
    assert.ok(path.resolve(result.installer).startsWith(directory + path.sep));
    assert.equal(await hash(result.installer), to.metadata.sha512, 'Assembled/fallback installer must match the signed release');
    if (preserved) assert.equal(await readFile(preserved, 'utf8'), 'synthetic pre-existing file');
    assert.equal(result.autoInstall, false);
    assert.equal(result.installAttempts, 0);
    assert.equal(result.differentialDisabled, false);
    assert.deepEqual(result.delivery.filter(event => event.stage === 'download'), [{
      type: 'update_delivery', stage: 'download', result: 'success',
      method: mode === 'incremental' ? 'delta' : skipsBaseline() ? 'full' : 'full_fallback',
      targetVersion: to.metadata.version,
    }]);
    assert.deepEqual(counts.region, { check: 1, download: 1 });
    assert.deepEqual(counts.probeSources.toSorted(), probesExpected ? ['cnb', 'github'] : []);
    assert.equal(counts.probeBytes, probesExpected && checkSource === preferred ? probeBytes : 0);
    assert.equal(counts.releases, 1);
    assert.equal(counts.manifests, 1);
    if (skipsBaseline()) assert.equal(counts.blockmaps, 0, 'No blockmaps without a usable installer baseline');
    else assert.ok(counts.blockmaps > 0, 'A usable baseline starts a differential transfer');
    if (mode === 'incremental') {
      assert.equal(result.firstFull, undefined);
      assert.equal(counts.rangeRequests, changed.length);
      assert.equal(counts.rangeBytes, changedBytes);
      assert.deepEqual(counts.fullSources, [], 'Successful differential download needs no full installer');
      assert.ok(counts.rangeBytes + counts.blockmapBytes < to.size);
      assert.equal(result.messages.some(message => message.includes('fallback to full download')), false);
    } else {
      assert.deepEqual(result.firstFull, { phase: 'downloading', progress: 0 },
        'Full download must start at zero before any full response arrives');
      const alternate = downloadSource === 'cnb' ? 'github' : 'cnb';
      assert.deepEqual(counts.fullSources, testsFailover() ? [downloadSource, alternate] : [downloadSource],
        'Each full transfer must use the selected source order exactly once');
      assert.equal(counts.fullBytes, to.size);
      if (mode === 'missing-old-blockmap' || mode === 'missing-blockmap') {
        assert.equal(counts.missingBlockmapVersion, mode === 'missing-old-blockmap' ? from.metadata.version : to.metadata.version);
        if (mirror) assert.equal(counts.upstreamOldBlockmapStatus, 404, 'The public old blockmap must actually return HTTP 404');
        assert.equal(counts.rangeRequests, 0, 'Missing blockmap must fall back before requesting binary ranges');
      }
      assert.equal(result.messages.some(message => message.includes('fallback to full download')), !skipsBaseline(), JSON.stringify(result.messages));
      if (mode === 'range-failure' || mode === 'failover-after-delta') assert.ok(counts.rangeRequests > 0);
      if (mode === 'corrupt-range' || mode === 'corrupt-base') {
        assert.equal(injectedCorruption, true);
        assert.equal(result.deltaPeak, 100, 'NSIS finished the differential transfer before detecting corruption');
        assert.ok(result.messages.some(message => /sha512 checksum mismatch/i.test(message)), JSON.stringify(result.messages));
      }
    }
    const summary = { checkSource, preferred, source: downloadSource, mode, ...counts, sha512Verified: true, signedManifestVerified: true, installed: false };
    allResults.push(summary);
    console.log(JSON.stringify(summary));
  }
  const incremental = allResults.find(result => result.mode === 'incremental');
  console.log(JSON.stringify({ passed: true, from: from.metadata.version, to: to.metadata.version,
    mirrorBase: mirror?.href,
    fullBytes: to.size, savedPercent: incremental && 100 * (1 - (incremental.rangeBytes + incremental.blockmapBytes) / to.size),
    productionAdapter: true, realNsisDownloader: true, results: allResults }));
} finally {
  if (app) {
    await app.evaluate(async () => { await globalThis.activeDifferentialUpdates?.dispose(); }).catch(() => {});
    await app.close();
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
