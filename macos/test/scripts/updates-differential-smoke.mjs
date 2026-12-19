import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import workspace from '../../../shared/scripts/workspace.mjs';
import { testRoot, electron } from '../../../shared/test/scripts/test-workspace.mjs';
import { offlineElectronEntry } from '../../../shared/test/scripts/offline-electron-entry.mjs';
import { holdDesktopAwake } from './desktop-session.mjs';
import { createMacDeltas } from '../../scripts/create-mac-delta.mjs';

const root = workspace.platformRoot;
const require = workspace.platformRequire;
const { signedMacUpdate, macUpdatePayload } = require(root + '/dist-electron/macos/electron/updates/manifest.js');
const { verifyDownload } = require(root + '/dist-electron/macos/electron/updates/download.js');
const { macDeltaName, manifestByteLimit } = require(root + '/dist-electron/shared/electron/backend/updates/releases.js');
const { transferPolicy } = require(root + '/dist-electron/shared/electron/backend/transferPolicy.js');
const { regionLookup, downloadUrl, cnbReleaseIndex, releaseRepository } = require(root + '/dist-electron/shared/electron/backend/downloads.js');
const args = process.argv.slice(2);
const archivePaths = args.filter(arg => arg.startsWith('--base=')).map(arg => arg.slice('--base='.length));
const targets = args.filter(arg => arg.startsWith('--target=')).map(arg => arg.slice('--target='.length));
const [targetInput] = targets;
const realArchives = args.length > 0;
if (realArchives)
  assert.ok(archivePaths.length >= 1 && archivePaths.length <= 2 && archivePaths.every(Boolean) &&
    targets.length === 1 && targetInput && args.length === archivePaths.length + 1,
  'Supply one or two --base ZIP paths and one --target ZIP path');
const archiveVersion = file => {
  const version = /^VoxCue-(\d+\.\d+\.\d+)-arm64\.zip$/.exec(path.basename(file))?.[1];
  assert.ok(version, 'Use an official versioned Mac ZIP name');
  return version;
};
const baseVersion = '1.5.3';
const olderVersion = '1.3.6';
const version = realArchives ? archiveVersion(targetInput) : '1.5.5';
const digest = bytes => createHash('sha512').update(bytes).digest('base64');
const deltaFields = ['delta', 'olderDelta'];

async function releasedInputs() {
  const { protocol, publicKey } = JSON.parse(await readFile(path.join(root, 'update-public-key.json')));
  assert.equal(protocol, 1);
  const yaml = createRequire(require.resolve('electron-updater/package.json'))('js-yaml');
  const zipName = path.basename(targetInput);
  const versions = archivePaths.map(archiveVersion);
  assert.equal(new Set(versions).size, versions.length, 'Select distinct Mac differential baselines');
  const planAssets = {};
  for (const [field, name] of [
    ['delta', macDeltaName(zipName)], ...versions.map(version => ['olderDelta', macDeltaName(zipName, version)]),
  ]) {
    const plan = await stat(path.join(path.dirname(targetInput), name)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (plan) {
      assert.ok(!planAssets[field] && plan.isFile() && plan.size > 0 && plan.size <= manifestByteLimit,
        `Invalid released differential asset ${name}`);
      planAssets[field] = { name, size: plan.size };
    }
  }
  async function authenticate(zip, supplemental) {
    const manifest = path.join(path.dirname(zip), 'latest-mac.yml');
    assert.ok((await stat(manifest)).size <= manifestByteLimit, 'Oversized release manifest');
    const metadata = await readFile(manifest);
    const file = signedMacUpdate(yaml.load(metadata.toString('utf8')), {
      version: archiveVersion(zip), manifest: 'latest-mac.yml',
      binary: { name: path.basename(zip), size: (await stat(zip)).size },
      ...supplemental,
    }, publicKey);
    await verifyDownload(zip, file);
    return { metadata, file };
  }
  const { file, metadata } = await authenticate(targetInput, planAssets);
  const plans = [];
  for (const [index, baseline] of archivePaths.entries()) {
    const baselineVersion = versions[index];
    const field = deltaFields.find(name => file[name]?.base.version === baselineVersion);
    assert.ok(field, `Missing or unauthenticated released Mac differential for ${baselineVersion}`);
    const descriptor = file[field];
    const { file: base } = await authenticate(baseline);
    assert.deepEqual(descriptor.base, { version: baselineVersion, size: base.size, sha512: base.sha512 },
      'The signed differential must identify the supplied base release');
    const plan = await readFile(path.join(path.dirname(targetInput), descriptor.url));
    assert.equal(plan.length, descriptor.size);
    assert.equal(digest(plan), descriptor.sha512, 'Released differential plan checksum mismatch');
    plans.push({ field, descriptor, plan, baseline });
  }
  return { publicText: publicKey, file, metadata, target: targetInput, plans };
}

async function syntheticInputs() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicText = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const AdmZip = require('adm-zip');
  const shared = randomBytes(transferPolicy.minFileBytes);
  const recent = randomBytes(512 * 1024);
  const releases = new Map();
  for (const releaseVersion of [olderVersion, baseVersion, version]) {
    const directory = path.join(testRoot, releaseVersion);
    const archive = new AdmZip();
    archive.addFile('VoxCue.app/changed.txt', Buffer.from(releaseVersion));
    archive.addFile('VoxCue.app/shared-data', shared);
    if (releaseVersion !== olderVersion) archive.addFile('VoxCue.app/recent-data', recent);
    const bytes = archive.toBuffer();
    const file = {
      version: releaseVersion, url: `VoxCue-${releaseVersion}-arm64.zip`, size: bytes.length, sha512: digest(bytes),
      minimumSystemVersion: '14.2', edSignature: sign(null, bytes, privateKey).toString('base64'),
    };
    const zip = path.join(directory, file.url);
    await mkdir(directory);
    await writeFile(zip, bytes);
    releases.set(releaseVersion, { directory, zip, file });
    if (releaseVersion !== version) {
      const signed = { ...file, voxcueSignature: sign(null, macUpdatePayload(file), privateKey).toString('base64') };
      await writeFile(path.join(directory, 'latest-mac.yml'), JSON.stringify({
        version: releaseVersion, minimumSystemVersion: file.minimumSystemVersion, files: [signed],
      }));
    }
  }
  const { directory, zip: target, file } = releases.get(version);
  // Pass the older directory first to verify the packager assigns the compatibility plan by version.
  const deltas = await createMacDeltas([releases.get(olderVersion).directory, releases.get(baseVersion).directory],
    target, file, privateKey, publicText);
  assert.equal(deltas.delta.base.version, baseVersion);
  assert.equal(deltas.delta.url, macDeltaName(file.url));
  assert.equal(deltas.olderDelta.base.version, olderVersion);
  assert.equal(deltas.olderDelta.url, macDeltaName(file.url, olderVersion));
  const plans = await Promise.all(deltaFields.map(async field => {
    const descriptor = deltas[field];
    return { field, descriptor, plan: await readFile(path.join(directory, descriptor.url)),
      baseline: releases.get(descriptor.base.version).zip };
  }));
  assert.notDeepEqual(plans[0].plan, plans[1].plan, 'The two baselines must reuse different byte ranges');
  const metadata = Buffer.from(JSON.stringify({ version, minimumSystemVersion: file.minimumSystemVersion, files: [{
    ...file, voxcueSignature: sign(null, macUpdatePayload(file), privateKey).toString('base64'), ...deltas,
  }] }));
  return { publicText, file, metadata, target, plans };
}

const { publicText, file, metadata, target, plans } = await (realArchives ? releasedInputs() : syntheticInputs());
const tag = 'v' + version;
const remainingBytes = plan => file.size - JSON.parse(plan).reduce((bytes, range) => bytes + range[2], 0);
for (const { plan } of plans) {
  const remaining = remainingBytes(plan);
  assert.ok(remaining > 1 && remaining + plan.length < file.size);
}
let mode = 'delta';
let preferredSource;
let traffic;
let servedManifest = metadata;
const server = createServer((request, response) => {
  const [, source, item] = request.url.split('/');
  const range = request.headers.range;
  assert.ok(!request.headers.authorization && !request.headers.cookie);
  if (item === 'region') {
    traffic.region++;
    // Simulate a VPN toggle after the check using only the loopback server.
    const mainland = mode === 'route-change' && traffic.region === 2 ? source !== 'cnb' : source === 'cnb';
    return response.end('loc=' + (mainland ? 'CN' : 'GB') + '\n');
  }
  if (item === 'releases') {
    const releases = [{
      tag_name: tag, draft: false, prerelease: false, published_at: '2026-11-24T00:00:00Z',
      assets: [
        { name: 'latest-mac.yml', size: servedManifest.length, state: 'uploaded' },
        { name: file.url, size: file.size, state: 'uploaded' },
        ...(mode === 'missing-plan' ? [] : plans.map(({ descriptor }) => ({
          name: descriptor.url, size: descriptor.size, state: 'uploaded',
        }))),
      ],
    }];
    return response.end(JSON.stringify(source === 'cnb' ? {schemaVersion: 1, releases} : releases));
  }
  if (item === 'manifest') return response.end(servedManifest);
  const published = plans.find(({ descriptor }) => descriptor.url === item);
  if (published) {
    const { plan } = published;
    const request = `${source}/${item}`;
    traffic.plans.push(request);
    traffic.transfers.push(request);
    traffic.planBytes += plan.length;
    return response.end(mode === 'bad-plan' ? Buffer.alloc(plan.length, 0x21) : plan);
  }
  if (item !== 'archive') return response.writeHead(404).end();
  if (range === 'bytes=0-' + (transferPolicy.probeBytes - 1) && !traffic.transfers.length) {
    traffic.probes.push(source);
    const faster = ['route-change', 'faster-mirror'].includes(mode) ? source !== preferredSource : source === preferredSource;
    response.writeHead(206, {
      'Content-Length': transferPolicy.probeBytes,
      'Content-Range': 'bytes 0-' + (transferPolicy.probeBytes - 1) + '/' + file.size,
    });
    if (!faster) return response.write(' ');
    return createReadStream(target, { start: 0, end: transferPolicy.probeBytes - 1 }).pipe(response);
  }
  traffic.transfers.push(`${source}/${range ? 'range' : 'full'}`);
  if (!range) {
    traffic.full.push(source);
    if (mode === 'resume' && source === preferredSource) {
      traffic.archiveBytes += 32768;
      response.writeHead(200);
      return createReadStream(target, { start: 0, end: 32767 }).pipe(response);
    }
    if (mode === 'mirror-unavailable' || (mode === 'mirror' && source === preferredSource))
      return response.writeHead(503).end();
    traffic.archiveBytes += file.size;
    response.writeHead(200, { 'Content-Length': file.size });
    if (mode === 'mirror-checksum' && source === preferredSource)
      return Readable.from([Buffer.alloc(file.size)]).pipe(response);
    return createReadStream(target).pipe(response);
  }
  traffic.ranges++;
  if (mode === 'range-http-error' || mode.startsWith('mirror')) return response.writeHead(503).end();
  if (mode === 'range-ignored') return response.writeHead(200, { 'Content-Length': file.size }).end();
  const match = /^bytes=(\d+)-(\d+)$/.exec(range);
  assert.ok(match);
  const [, first, last] = match;
  const start = Number(first), end = Number(last);
  assert.ok(start <= end && end < file.size);
  if (mode === 'resume') assert.equal(range, 'bytes=32768-' + (file.size - 1));
  if (mode === 'delta-resume' && !traffic.interrupted && end - start > 1) {
    traffic.interrupted = { start: start + 1, end };
    traffic.archiveBytes++;
    response.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + file.size });
    return createReadStream(target, { start, end: start }).pipe(response);
  }
  if (traffic.interrupted && !traffic.resumed) {
    assert.notEqual(source, preferredSource);
    assert.deepEqual({ start, end }, traffic.interrupted);
    traffic.resumed = true;
  }
  if (mode === 'bad-range') return response.writeHead(206, {
    'Content-Length': end - start + 1, 'Content-Range': 'bytes */' + file.size,
  }).end();
  response.writeHead(206, {
    'Content-Length': end - start + 1, 'Content-Range': 'bytes ' + start + '-' + end + '/' + file.size,
  });
  if (mode === 'cancel') return response.write(' ');
  traffic.archiveBytes += end - start + 1;
  if (mode === 'bad-assembled') return Readable.from([Buffer.alloc(end - start + 1)]).pipe(response);
  return createReadStream(target, { start, end }).pipe(response);
});

const release = holdDesktopAwake();
let host;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const entry = path.join(testRoot, 'differential-entry.cjs');
  await writeFile(entry, "require('electron').app.whenReady();");
  host = await electron.launch({ args: [await offlineElectronEntry(entry, { loopbackPort: port })] });
  const modes = realArchives
    ? plans.flatMap(({ descriptor }) => [
        ['github', 'delta'], ['cnb', 'delta'], ['cnb', 'range-ignored'], ['github', 'mirror'], ['cnb', 'mirror'],
      ].map(([source, mode]) => [source, mode, descriptor.base.version]))
    : [
        ['github', 'delta'], ['cnb', 'delta'], ['cnb', 'range-ignored'], ['github', 'range-http-error'],
        ['github', 'faster-mirror'], ['github', 'route-change'], ['cnb', 'route-change'], ['github', 'resume'], ['cnb', 'resume'],
        ['github', 'delta-resume', olderVersion], ['cnb', 'delta-resume', olderVersion],
        ['github', 'bad-range'], ['github', 'bad-plan'], ['github', 'bad-assembled'], ['github', 'missing-plan'],
        ['github', 'bad-signature'], ['github', 'no-baseline'], ['github', 'bad-baseline'], ['github', 'cancel'],
        ['github', 'mirror'], ['cnb', 'mirror-checksum'], ['github', 'mirror-unavailable'],
        ['github', 'delta', olderVersion], ['cnb', 'delta', olderVersion],
        ['cnb', 'mirror', baseVersion], ['github', 'mirror', olderVersion], ['cnb', 'mirror', olderVersion],
        ['github', 'no-baseline', olderVersion], ['cnb', 'bad-baseline', olderVersion],
        ['cnb', 'bad-signature', olderVersion], ['github', 'unmatched-baseline', '1.5.2'],
      ];
  for (const [source, scenario, installedVersion = baseVersion] of modes) {
    preferredSource = source;
    mode = scenario;
    traffic = { probes: [], archiveBytes: 0, planBytes: 0, full: [], plans: [], ranges: 0, region: 0, transfers: [] };
    const selected = plans.find(({ descriptor }) => descriptor.base.version === installedVersion);
    servedManifest = metadata;
    if (mode === 'bad-signature') {
      const damaged = JSON.parse(metadata);
      damaged.files[0][selected.field].signature = file.edSignature;
      servedManifest = Buffer.from(JSON.stringify(damaged));
    }
    const cache = path.join(testRoot, `${source}-${installedVersion}-${mode}`);
    const archives = path.join(cache, 'archives');
    const baseline = path.join(archives, 'VoxCue-' + installedVersion + '-arm64.zip');
    await mkdir(archives, { recursive: true });
    if (mode === 'bad-baseline') {
      const other = plans.find(plan => plan !== selected);
      assert.ok(other, 'Wrong-baseline scenario requires two real ZIP fixtures');
      await copyFile(other.baseline, baseline, constants.COPYFILE_FICLONE);
    } else if (!['no-baseline', 'resume', 'faster-mirror'].includes(mode)) {
      await copyFile((selected ?? plans[0]).baseline, baseline, constants.COPYFILE_FICLONE);
    }
    const result = await host.evaluate(async ({ app, net }, options) => {
      const require = process.getBuiltinModule('module').createRequire(options.root + '/package.json');
      const { MacUpdateDriver } = require(options.root + '/dist-electron/macos/electron/updates/driver.js');
      const { UpdateService } = require(options.root + '/dist-electron/shared/electron/backend/updates/service.js');
      const fetch = net.fetch;
      const urls = new Map(options.urls);
      let timer;
      const getVersion = app.getVersion;
      app.getVersion = () => options.installedVersion;
      net.fetch = async (input, init) => {
        const url = String(input);
        const item = urls.get(url) ??
          (url.startsWith(options.githubIndex) ? '/github/releases' : undefined);
        if (!item) throw Error('Unexpected differential request: ' + url);
        const range = new Headers(init?.headers).get('range');
        if (options.mode === 'cancel' && range && range !== options.probeRange)
          timer = setTimeout(() => service.cancel(), 250);
        return fetch('http://127.0.0.1:' + options.port + item, init);
      };
      const driver = new MacUpdateDriver(options.publicText, { cancel() {} }, options.cache);
      const events = [];
      const automatic = options.source === 'cnb';
      const service = new UpdateService({
        driver, currentVersion: options.installedVersion, autoDownload: automatic,
        isInterviewActive: () => false, prepareInstall: async () => false, emit() {},
        captureOperations: () => ({ record(event) { if (event.stage === 'download') events.push(event); } }),
      });
      try {
        await service.start();
        if (!automatic) await service.download();
        return { state: service.state().phase, events };
      } finally {
        clearTimeout(timer);
        await service.dispose();
        net.fetch = fetch;
        app.getVersion = getVersion;
      }
    }, {
      root, publicText, installedVersion, cache, mode, source, port, probeRange: 'bytes=0-' + (transferPolicy.probeBytes - 1),
      githubIndex: `https://api.github.com/repos/${releaseRepository}/releases?`,
      urls: [
        [regionLookup, '/' + source + '/region'], [cnbReleaseIndex, '/cnb/releases'],
        ...['github', 'cnb'].flatMap(channel => [
          [downloadUrl(channel, tag, 'latest-mac.yml').href, '/' + channel + '/manifest'],
          ...plans.map(({ descriptor }) => [downloadUrl(channel, tag, descriptor.url).href, `/${channel}/${descriptor.url}`]),
          [downloadUrl(channel, tag, file.url).href, '/' + channel + '/archive'],
        ]),
      ],
    });
    const archive = path.join(archives, file.url);
    await assert.rejects(access(archive + '.partial'), { code: 'ENOENT' });
    assert.equal(traffic.region, 2);
    assert.deepEqual(traffic.probes.sort(), ['cnb', 'github']);
    const directFull = ['faster-mirror', 'resume', 'missing-plan', 'bad-signature', 'no-baseline', 'bad-baseline', 'unmatched-baseline'].includes(mode);
    const mirror = source === 'cnb' ? 'github' : 'cnb';
    const channel = ['route-change', 'faster-mirror'].includes(mode) ? mirror : source;
    assert.deepEqual(traffic.plans, directFull ? [] : [`${channel}/${selected.descriptor.url}`]);
    if (mode === 'cancel') {
      assert.deepEqual(result, { state: 'available', events: [
        { type: 'update_delivery', stage: 'download', method: 'delta', result: 'cancelled', targetVersion: version },
      ] });
      assert.deepEqual(traffic.full, []);
      assert.equal(traffic.ranges, 1);
      await assert.rejects(access(archive), { code: 'ENOENT' });
    } else if (mode === 'mirror-unavailable') {
      assert.deepEqual(result, { state: 'error', events: [
        { type: 'update_delivery', stage: 'download', method: 'full_fallback', result: 'failure', targetVersion: version },
      ] });
      assert.deepEqual(traffic.full, [source, mirror]);
      await assert.rejects(access(archive), { code: 'ENOENT' });
    } else {
      const method = ['delta', 'delta-resume', 'route-change'].includes(mode) ? 'delta' : directFull ? 'full' : 'full_fallback';
      assert.deepEqual(result, { state: 'downloaded', events: [
        { type: 'update_delivery', stage: 'download', method, result: 'success', targetVersion: version },
      ] });
      await verifyDownload(archive, file);
      if (method === 'delta') {
        if (mode === 'route-change') assert.ok(traffic.transfers.every(t => t.startsWith(mirror + '/')));
        if (mode === 'delta-resume') assert.equal(traffic.resumed, true);
        assert.deepEqual(traffic.full, []);
        assert.ok(traffic.ranges > 0);
        assert.equal(traffic.archiveBytes, remainingBytes(selected.plan));
      } else {
        assert.deepEqual(traffic.full, mode.startsWith('mirror') ? [source, mirror] : [channel]);
        if (mode.startsWith('mirror')) {
          assert.deepEqual(traffic.transfers, [
            `${source}/${selected.descriptor.url}`, `${source}/range`, `${source}/full`, `${mirror}/full`,
          ]);
          assert.equal(traffic.ranges, 1);
          assert.equal(traffic.archiveBytes, file.size * (mode === 'mirror-checksum' ? 2 : 1));
        }
        if (mode === 'range-ignored') {
          assert.equal(traffic.ranges, 1);
          assert.equal(traffic.archiveBytes, file.size);
        }
        if (mode === 'faster-mirror') {
          assert.deepEqual(traffic.transfers, [mirror + '/full']);
          assert.equal(traffic.archiveBytes, file.size);
        } else if (mode === 'resume') {
          assert.deepEqual(traffic.transfers, [source + '/full', mirror + '/range']);
          assert.equal(traffic.archiveBytes, file.size);
        } else if (directFull) assert.equal(traffic.ranges, 0);
      }
    }
    console.log('PASS', `${installedVersion} -> ${version}`, source, mode, { ...traffic, fullZip: file.size });
    await rm(cache, { recursive: true, force: true });
  }
} finally {
  if (host) await host.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  release();
}
