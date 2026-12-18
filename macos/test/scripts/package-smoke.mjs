import { stageModelFixtures } from '../../../shared/test/scripts/model-fixtures.mjs';
import { verifyCachedComponent } from '../../../shared/test/scripts/verify-model-cache.mjs';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import {
  connectUiAccount,
  installUiAccount,
  closeUiApp,
} from '../../../shared/test/scripts/install-ui-account.mjs';
import workspace from '../../../shared/scripts/workspace.mjs';
import { readFile, readdir, mkdir, lstat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, verify } from 'node:crypto';
import assert from 'node:assert/strict';
import { verifyLocalApp } from '../../scripts/development-signing.mjs';
import { verifyVaultCredentials } from '../../scripts/build-vault-credentials.mjs';
import { dmgTools } from '../../scripts/dmg-tools.mjs';
import { dmgLayout, withMountedDmg } from '../../scripts/dmg.mjs';
import { holdDesktopAwake, requireUnlockedDesktop } from './desktop-session.mjs';
import { assertLocalizedPermissions } from './assert-localized-permissions.mjs';
import { verifyPreviousVersionData } from './package-upgrade-data.mjs';
import { upgradeBaselinesFor } from './package-upgrade-baselines.mjs';
import { requireGuestIsolation } from './guest-isolation.mjs';
import { launchGuestAsar } from './guest-asar-host.mjs';
import { productionFuses } from '../../scripts/production-runtime.mjs';
import { numberedBuildReplicas } from '../../scripts/numbered-build-replicas.mjs';
import { verifyBundledProviderRuntimes, verifyWorkerModules } from '../../scripts/worker-asar.mjs';
if (!process.argv.includes('--static-only')) await requireGuestIsolation();
const args = process.argv.slice(2);
const upgradeVersions = upgradeBaselinesFor(args);
if ((args.includes('--static-only') && args.some(arg => arg.startsWith('--from='))) ||
    args.some(arg => !arg.startsWith('--from=') &&
    !['--static-only', '--install-archive', '--upgrades-only'].includes(arg)))
  throw Error('Use --static-only on the owner or run installation and upgrades through the disposable guest runner.');
const require = createRequire(import.meta.url);
const version = JSON.parse(
  await readFile(path.join(workspace.platformRoot, 'package.json'), 'utf8'),
).version;
const release =
  process.env.VOXCUE_TEST_RELEASE_DIR || path.join(workspace.platformRoot, 'release', version);
const zipName = `VoxCue-${version}-arm64.zip`;
const zip = path.join(release, zipName);
const pinned = JSON.parse(
  await readFile(path.join(workspace.platformRoot, 'update-public-key.json'), 'utf8'),
);
const { signedMacUpdate, publicUpdateKey } = require(
  path.join(workspace.platformRoot, 'dist-electron/macos/electron/updates/manifest.js'),
);
const { macDeltaName, macOlderDeltaBaseline, releaseCandidates } = require(
  path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/updates/releases.js'),
);
const deltaNames = (await readdir(release)).filter((name) =>
  name === macDeltaName(zipName) || macOlderDeltaBaseline(zipName, name) !== undefined,
);
const assets = await Promise.all(['latest-mac.yml', zipName, ...deltaNames].map(async (name) => {
  const info = await lstat(path.join(release, name));
  assert.ok(info.isFile() && info.size > 0, `Invalid release asset ${name}`);
  return { name, size: info.size, state: 'uploaded' };
}));
const [candidate] = releaseCandidates([{
  tag_name: 'v' + version, published_at: new Date().toISOString(), draft: false, prerelease: false, assets,
}], 'macos-arm64');
assert.ok(candidate, 'Missing complete Mac update assets');
const metadata = JSON.parse(await readFile(path.join(release, candidate.manifest), 'utf8'));
const update = signedMacUpdate(metadata, candidate, pinned.publicKey);
assert.equal(update.minimumSystemVersion, '14.2');
const advertisedFile = metadata.files.find((file) => file.url === update.url);
const unverifiedPlans = new Set(deltaNames);
for (const field of ['delta', 'olderDelta']) {
  if (advertisedFile[field] === undefined) continue;
  const plan = update[field];
  assert.ok(plan, `Missing or unauthenticated Mac update plan ${field}`);
  const bytes = await readFile(path.join(release, plan.url));
  assert.equal(bytes.length, plan.size, `Incorrect Mac update plan size for ${plan.url}`);
  assert.equal(createHash('sha512').update(bytes).digest('base64'), plan.sha512,
    `Incorrect Mac update plan checksum for ${plan.url}`);
  unverifiedPlans.delete(plan.url);
}
assert.equal(unverifiedPlans.size, 0, `Unverified Mac update plans: ${[...unverifiedPlans].join(', ')}`);
assert.equal(
  verify(
    null,
    await readFile(zip),
    publicUpdateKey(pinned.publicKey),
    Buffer.from(update.edSignature, 'base64'),
  ),
  true,
  'The final update archive must authenticate with the existing pinned public key',
);
const hash = createHash('sha512');
for await (const chunk of createReadStream(zip)) hash.update(chunk);
assert.equal(hash.digest('base64'), update.sha512);
console.log(
  `PASS: final ZIP and ${deltaNames.length} differential plan(s) match the pinned update signatures and SHA512.`,
);
const root = path.join(testRoot, 'installed');
await mkdir(root);
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status) throw result.error ?? Error(`${command}: ${result.stderr}`);
  return result.stdout;
};
run('/usr/bin/ditto', ['-x', '-k', zip, root]);
const bundle = path.join(root, 'VoxCue.app');
const signing = JSON.parse(
  await readFile(path.join(workspace.platformRoot, 'local-signing-public.json'), 'utf8'),
);
verifyLocalApp(bundle, signing, 'com.voxcue.app');
await assertLocalizedPermissions(bundle);
assert.equal(
  run('/usr/bin/lipo', ['-archs', path.join(bundle, 'Contents/MacOS/VoxCue')]).trim(),
  'arm64',
);
const resources = path.join(bundle, 'Contents/Resources');
const audioInput = 'com.apple.security.device.audio-input';
for (const target of [bundle, path.join(resources, 'native/VoxCue.Audio')]) {
  const entitlements = run('/usr/bin/codesign', ['-d', '--entitlements', '-', target])
    .replace(/\s+/g, '');
  assert.ok(
    entitlements.includes(`<key>${audioInput}</key><true/>`) ||
      entitlements.includes(`[Key]${audioInput}[Value][Bool]true`),
    `The signed bundle must permit audio input for ${target}`,
  );
}
assert.equal(run('/usr/bin/lipo', ['-archs', path.join(resources, 'native/VoxCue.AudioClock.node')]).trim(), 'arm64');
assert.equal(run('/usr/bin/lipo', ['-archs', path.join(resources, 'native/VoxCue.WindowCursor.node')]).trim(), 'arm64');
const { sileroModel, sileroLicense, validSileroAsset } = await import('../../../shared/scripts/silero-assets.mjs');
for (const [directory, asset] of [['native', sileroModel], ['licenses', sileroLicense]]) {
  assert.ok(validSileroAsset(asset, await readFile(path.join(resources, directory, asset.name))), asset.name);
}
const credentialHelper = path.join(resources, 'native/VoxCue');
verifyVaultCredentials(credentialHelper, signing);
assert.deepEqual(
  await readFile(credentialHelper),
  await readFile(path.join(workspace.platformRoot, 'native/bin/VoxCue')),
  'Packaging must preserve the fixed credential helper bytes and Keychain identity',
);
const config = JSON.parse(await readFile(path.join(resources, 'voxcue-update.json'), 'utf8'));
assert.equal(config.publicKey, pinned.publicKey);
assert.equal(
  run('/usr/libexec/PlistBuddy', [
    '-c',
    'Print :SUPublicEDKey',
    path.join(bundle, 'Contents/Info.plist'),
  ]).trim(),
  config.publicKey,
);
const asar = await import(workspace.platformRequire.resolve('@electron/asar'));
const entries = asar.listPackage(path.join(resources, 'app.asar'));
const archive = path.join(resources, 'app.asar');
const assetManifest = JSON.parse(asar.extractFile(archive, 'dist/.vite/manifest.json'));
const rendererFiles = await readdir(path.join(workspace.platformRoot, 'dist'), { recursive: true, withFileTypes: true });
const rendererPaths = rendererFiles.filter(entry => entry.isFile())
  .map(file => '/' + path.relative(workspace.platformRoot, path.join(file.parentPath, file.name)));
const replicas = new Set(await numberedBuildReplicas(rendererPaths));
for (const entry of rendererPaths) {
  if (replicas.has(entry)) {
    assert.ok(!entries.includes(entry), 'Numbered build replica in the package: ' + entry);
    continue;
  }
  const relative = entry.slice(1);
  assert.ok(asar.extractFile(archive, relative).equals(await readFile(path.join(workspace.platformRoot, relative))),
    'Packaged renderer differs: ' + relative);
}
assert.ok(Object.values(assetManifest).some((chunk) => chunk.isEntry && chunk.src === 'mobile.html'));
assert.ok(entries.some((file) => /^\/dist\/assets\/cloudRecordJson\.worker-[\w-]+\.js$/.test(file)));
const illustration = assetManifest['src/assets/interview-easter-egg.jpg'].file;
for (const file of ['index.html', 'voxcue.png', 'voxcue-source.png', illustration]) {
  const output = '/dist/' + file;
  assert.ok(entries.includes(output), 'Required renderer output: ' + output);
  assert.ok(
    !entries.some((entry) => entry !== output && entry.replace(/ \d+(?=\.[^/]+$)/, '') === output),
    'Unexpected numbered copy of ' + output,
  );
}
const integrity = JSON.parse(run('/usr/bin/plutil', [
  '-extract', 'ElectronAsarIntegrity', 'json', '-o', '-', path.join(bundle, 'Contents/Info.plist'),
]));
assert.deepEqual(integrity['Resources/app.asar'], {
  algorithm: 'SHA256', hash: createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex'),
});
await productionFuses(path.join(bundle, 'Contents/Frameworks/Electron Framework.framework/Electron Framework'));
for (const file of [
  'dist-electron/shared/electron/backend/speech/controller.js',
  'dist-electron/shared/electron/backend/cancellable.js',
  'dist-electron/shared/electron/backend/atomicFile.js',
  'dist-electron/shared/electron/backend/screenshot/worker.js',
  'dist-electron/shared/electron/backend/screenshot/host.js',
  'node_modules/@img/sharp-darwin-arm64/lib/sharp-darwin-arm64-0.35.6.node',
  'node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.8.dylib',
]) {
  assert.equal(asar.statFile(archive, file).unpacked, true, 'Actual unpacked runtime closure: ' + file);
  assert.ok((await lstat(path.join(archive + '.unpacked', file))).isFile());
  if (/\.(node|dylib)$/.test(file))
    assert.equal(run('/usr/bin/lipo', ['-archs', path.join(archive + '.unpacked', file)]).trim(), 'arm64');
}
await verifyWorkerModules(archive);
assert.equal(
  JSON.parse(
    asar.extractFile(path.join(resources, 'app.asar'), 'node_modules/ws/package.json').toString(),
  ).version,
  '8.23.1',
);
assert.ok(entries.includes('/dist/mobile.html'));
assert.ok(entries.includes('/dist/.vite/manifest.json'));
assert.equal(
  JSON.parse(
    asar.extractFile(path.join(resources, 'app.asar'), 'node_modules/zod/package.json').toString(),
  ).version,
  '4.6.7',
);
assert.ok(
  !entries.some((file) => /\/node_modules\/zod\/.* \d+\./.test(file)),
  'File Provider numbered replicas must not enter the runtime archive',
);
assert.equal(
  JSON.parse(asar.extractFile(path.join(resources, 'app.asar'), 'package.json').toString()).version,
  version,
);
for (const key of ['CFBundleVersion', 'CFBundleShortVersionString'])
  assert.equal(
    run('/usr/libexec/PlistBuddy', [
      '-c',
      'Print :' + key,
      path.join(bundle, 'Contents/Info.plist'),
    ]).trim(),
    version,
  );
const bundleIcon = run('/usr/libexec/PlistBuddy', [
  '-c',
  'Print :CFBundleIconFile',
  path.join(bundle, 'Contents/Info.plist'),
]).trim();
assert.equal(path.basename(bundleIcon), bundleIcon);
assert.deepEqual(
  await readFile(
    path.join(resources, bundleIcon.endsWith('.icns') ? bundleIcon : bundleIcon + '.icns'),
  ),
  await readFile(path.join(workspace.platformRoot, 'public/voxcue.icns')),
  'The final application must carry the current branded ICNS artwork',
);
assert.ok(!entries.some((file) => /^\/(?:\.tools|\.git|test|server|admin|windows)\//.test(file)));
assert.ok(!entries.some((file) => file.includes('ed25519.key')));
assert.ok(
  !entries.some((file) =>
    /development-signing|keychain-password|local-signing-public|\.keychain-db/.test(file),
  ),
);
assert.ok(entries.includes('/dist-electron/macos/electron/speech/echoCancellation.js'));
assert.ok(entries.some((file) => file.endsWith('/webrtcaec3.js/dist/webrtcaec3-0.3.0.wasm')));
assert.equal(
  await lstat(path.join(resources, 'native/VoxCue.WindowMaterial.node')).catch(() => null),
  null,
);
assert.ok(entries.includes('/dist-electron/macos/electron/updates/driver.js'));
assert.ok(entries.includes('/dist-electron/macos/electron/credentials.js'));
assert.ok(!entries.some((file) => /node_modules\/onnxruntime-web(?:\/|$)/.test(file)));
assert.ok(entries.includes('/dist-electron/shared/electron/backend/copilot/runtime.js'));
assert.ok(entries.includes('/dist-electron/shared/electron/backend/chat/codexUsage.js'));
await verifyBundledProviderRuntimes(archive);
assert.ok(!entries.some(file => /\.(?:[cm]?js|ts)\.map$/.test(file)));
const onnxDirectory = '/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/';
assert.ok(entries.includes(onnxDirectory + 'onnxruntime_binding.node'));
assert.ok(entries.includes(onnxDirectory + 'libonnxruntime.1.dylib'));
assert.ok(!entries.includes(onnxDirectory + 'libonnxruntime.1.30.0.dylib'));
assert.ok(entries.includes('/dist-electron/shared/electron/backend/knowledge/legacyDocWorker.js'));
for (const name of ['word-extractor', 'chardet'])
  assert.ok(entries.includes('/node_modules/' + name + '/package.json'));
assert.equal(await lstat(path.join(resources, 'models')).catch(() => null), null);
const tools = await dmgTools();
const layout = JSON.parse(await readFile(tools.layout, 'utf8'));
const mount = path.join(testRoot, 'dmg-mount');
await mkdir(mount);
await withMountedDmg(
  path.join(release, `VoxCue-${version}-arm64.dmg`),
  mount,
  async () => {
    const stored = JSON.parse(dmgLayout(tools, 'read', mount));
    assert.deepEqual(stored.positions, {
      'VoxCue.app': [layout.application.x, layout.application.y],
      Applications: [layout.destination.x, layout.destination.y],
    });
    assert.equal(stored.destination, '/Applications');
    assert.equal(stored.iconView.iconSize, layout.iconSize);
    assert.equal(stored.iconView.backgroundType, 2);
    assert.equal(stored.window.ShowToolbar, false);
    assert.equal(stored.window.ShowSidebar, false);
    const dmgApp = path.join(mount, 'VoxCue.app');
    verifyLocalApp(dmgApp, signing, 'com.voxcue.app');
    for (const file of ['Contents/MacOS/VoxCue', 'Contents/Resources/app.asar'])
      assert.deepEqual(
        await readFile(path.join(dmgApp, file)),
        await readFile(path.join(bundle, file)),
      );
    const info = run('/usr/bin/tiffutil', [
      '-info',
      path.join(mount, '.background/background.tiff'),
    ]);
    assert.equal((info.match(/^Directory at /gm) ?? []).length, 2);
    assert.match(info, /Resolution: 144, 144/);
  },
  true,
);
console.log(
  'PASS: final DMG preserves the signed ZIP app, installation layout and Retina background.',
);
assert.equal(
  run('/usr/libexec/PlistBuddy', [
    '-c',
    'Print :LSMinimumSystemVersion',
    path.join(bundle, 'Contents/Info.plist'),
  ]).trim(),
  '14.2',
);
const frameworkVersion = run('/usr/libexec/PlistBuddy', [
  '-c',
  'Print :CFBundleVersion',
  path.join(bundle, 'Contents/Frameworks/Electron Framework.framework/Resources/Info.plist'),
]).trim();
assert.equal(frameworkVersion, workspace.platformRequire('electron/package.json').version);
console.log(
  'PASS: final framework metadata and Mach-O architecture match the pinned Electron release; no product executable launched.',
);
if (process.argv.includes('--static-only')) {
  console.log(
    'PENDING: production GUI/native acceptance requires OS isolation; only static artifact checks ran.',
  );
  process.exit(2);
}
const releaseDesktop = holdDesktopAwake();
const cacheSource = process.env.VOXCUE_TEST_COMPONENT_CACHE;
if (process.argv.includes('--upgrades-only')) {
  assert.ok(cacheSource && path.isAbsolute(cacheSource));
  await checkUpgrades(cacheSource);
  process.exit(0);
}
const loginHitProbe = path.join(testRoot, 'login-hit-probe.node');
run('/usr/bin/xcrun', [
  'clang++',
  '-std=c++17',
  '-fobjc-arc',
  '-DNAPI_VERSION=8',
  '-bundle',
  '-undefined',
  'dynamic_lookup',
  '-arch',
  'arm64',
  '-mmacosx-version-min=14.2',
  '-I',
  path.join(workspace.platformRoot, '.cache/node-api-headers'),
  path.join(workspace.platformRoot, 'test/fixtures/login-hit-probe.mm'),
  '-framework',
  'AppKit',
  '-o',
  loginHitProbe,
]);
run('/usr/bin/codesign', ['--force', '--sign', '-', loginHitProbe]);
const installArchive = process.argv.includes('--install-archive');
const profile = path.join(testRoot, 'VoxCue');
await mkdir(path.join(testRoot, 'tmp'));
const { packagesFor } = require(
  path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/components/catalog.js'),
);
const { componentLocation } = require(
  path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/components/service.js'),
);
const cachedPackages = packagesFor(process.platform, process.arch).filter((pkg) => !pkg.optional);
if (cacheSource)
  await stageModelFixtures(
    path.resolve(cacheSource),
    path.join(profile, 'artifact-components'),
    cachedPackages,
    componentLocation,
  );
const app = await launchGuestAsar(bundle, {
  env: {
    ...process.env,
    COPILOT_TEST_USER_DATA: profile,
    TMPDIR: path.join(testRoot, 'tmp'),
    CFFIXED_USER_HOME: path.join(testRoot, 'foundation-home'),
    XDG_CACHE_HOME: path.join(testRoot, 'cache'),
    XDG_DATA_HOME: path.join(testRoot, 'data'),
    XDG_STATE_HOME: path.join(testRoot, 'state'),
    VITE_DEV_SERVER_URL: '',
    // This is a real packaged host, so telemetry is enabled. Keep all synthetic
    // package activity local; model/update fixtures use their own transports.
    VOXCUE_ACCOUNT_API: '',
  },
});
try {
  const page = await app.firstWindow();
  page.on('pageerror', error => console.error('Guest final renderer:', error.message));
  try {
    await page.getByRole('heading', { name: '登录 VoxCue', exact: true }).waitFor();
  } catch (error) {
    console.error('Guest login state:', await page.evaluate(() => ({
      url: location.href, language: window.desktop?.systemLanguage,
      headings: [...document.querySelectorAll('h1,h2')].map(node => node.textContent),
      text: document.body.innerText.slice(0, 2000),
    })).catch(() => ({ unavailable: true })));
    throw error;
  }
  const loginWindowId = await (await app.browserWindow(page)).evaluate((window) => window.id);
  const assertNativeLoginHit = async (point, expected, label) => {
    const deadline = Date.now() + 5000;
    let actual;
    do {
      requireUnlockedDesktop();
      actual = await app.evaluate(
        ({ app, BrowserWindow }, { probe, point, id, owner }) => {
          if (!app.getPath('userData').startsWith(owner + '/'))
            throw Error('Synthetic package profile required');
          const load = process
            .getBuiltinModule('module')
            .createRequire(app.getAppPath() + '/package.json');
          return JSON.parse(
            load(probe).probe(BrowserWindow.fromId(id).getNativeWindowHandle(), point.x, point.y),
          );
        },
        { probe: loginHitProbe, point, id: loginWindowId, owner: testRoot },
      );
      if (actual.nativeHit && actual.contentReceivesMouse === expected) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.fail(label + ': ' + JSON.stringify(actual));
  };
  const assertNativeButton = async (name) => {
    const point = await page.getByRole('button', { name, exact: true }).evaluate((node) => {
      const box = node.getBoundingClientRect();
      return {
        x: (box.left + box.width / 2) / innerWidth,
        y: (box.top + box.height / 2) / innerHeight,
      };
    });
    await assertNativeLoginHit(point, true, name + ' must receive native mouse input');
  };
  await assertNativeLoginHit(
    { x: 0.5, y: 36 / (await page.evaluate(() => innerHeight)) },
    false,
    'Packaged top drag strip',
  );
  await assertNativeButton('找回密码');
  await page.getByRole('button', { name: '找回密码', exact: true }).click();
  await assertNativeButton('获取验证码');
  // Do not request a real code; this checks native routing of the final ASAR.
  await page.getByRole('button', { name: '返回登录', exact: true }).click();
  console.log(
    'PASS: final packaged Mac login top-only native drag and reset/code content hit routing; no real code requested.',
  );
  assert.equal(
    await app.evaluate(() => process.versions.electron),
    workspace.platformRequire('electron/package.json').version,
  );
  assert.equal(
    await page.evaluate(() =>
      window.desktop.enterDemo().then(
        () => false,
        () => true,
      ),
    ),
    true,
    'Packaged demo entry must be rejected before fixture injection',
  );
  const fixtures = require(path.join(workspace.sharedRoot, 'test/scripts/rag-fixtures.cjs'));
  const checks = await app.evaluate(
    async ({ app, utilityProcess, net }, fixture) => {
      const require = process
        .getBuiltinModule('module')
        .createRequire(app.getAppPath() + '/package.json');
      const path = require('node:path'),
        fs = require('node:fs');
      const assert = require('node:assert/strict');
      const { Worker } = require('node:worker_threads');
      const unpacked = app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked');
      await require(fixture.remoteWorkers)(unpacked,
        path.join(process.resourcesPath, 'native/silero_vad.onnx'), fixture.remoteAudio,
        path.join(app.getPath('userData'), 'absent-asr-components'));
      const screenshot = await require(fixture.screenshotChecks)({ runtimeRoot: app.getAppPath() });
      console.log(
        'PASS: final ASAR screenshot continuous encoding, actual Worker exits/RSS convergence and synthetic error/cancel/load/timeout boundaries; no screen capture.',
        screenshot,
      );
      const { ComponentService, componentPaths, componentLocation } = require(
        app.getAppPath() + '/dist-electron/shared/electron/backend/components/service.js',
      );
      const { packagesFor } = require(
        app.getAppPath() + '/dist-electron/shared/electron/backend/components/catalog.js',
      );
      const cache = path.join(app.getPath('userData'), 'artifact-components');
      const packages = packagesFor(process.platform, process.arch);
      const options = { root: cache, packages, managed: true, emit() {} };
      const components = new ComponentService({ ...options, fetch: net.fetch.bind(net) });
      try {
        assert.equal((await components.status()).phase, fixture.reuse ? 'ready' : 'needed');
        assert.equal((await components.download()).phase, 'ready');
        const extra = path.join(
          componentLocation(
            cache,
            packages.find((item) => item.id === 'speech'),
          ),
          'protected-original.txt',
        );
        fs.writeFileSync(extra, 'Synthetic protected original');
        assert.equal((await components.remove('speech')).phase, 'error');
        assert.equal(fs.readFileSync(extra, 'utf8'), 'Synthetic protected original');
        fs.unlinkSync(extra);
      } finally {
        components.dispose();
      }
      const cached = new ComponentService({
        ...options,
        fetch() {
          throw Error('Verified cache must not require network');
        },
      });
      try {
        assert.equal((await cached.status()).phase, 'ready');
        assert.equal((await cached.download()).phase, 'ready');
      } finally {
        cached.dispose();
      }
      const models = componentPaths(cache, packages);
      const model = models.speechModels;
      const worker = new Worker(
        path.join(unpacked, 'dist-electron/shared/electron/backend/speech/worker.js'),
      );
      try {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(Error('Packaged ASR initialization timeout')),
            45000,
          );
          worker.once('error', (error) => {
            clearTimeout(timeout);
            reject(error);
          });
          worker.on('message', (message) => {
            if (!message.ready && !message.error) return;
            clearTimeout(timeout);
            message.error ? reject(Error(message.error)) : resolve();
          });
          worker.postMessage({
            op: 'init',
            directory: model,
          });
        });
      } finally {
        await worker.terminate();
      }
      const child = utilityProcess.fork(
        path.join(unpacked, 'dist-electron/macos/electron/speech/process.js'),
        [],
        { serviceName: 'VoxCue temporary package verification', stdio: 'pipe' },
      );
      const exited = new Promise(resolve => child.once('exit', resolve));
      try {
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(Error('Packaged speech utility timeout')), 15000);
          child.on('message', (message) => {
            if (message.error) {
              clearTimeout(timeout);
              reject(Error(message.error));
            } else if (message.id === 'init')
              child.postMessage({ id: 'status', call: { op: 'status' } });
            else if (message.id === 'status') {
              clearTimeout(timeout);
              assert.equal(message.value.state, 'idle');
              resolve();
            }
          });
          child.once('exit', (code) => {
            clearTimeout(timeout);
            reject(Error('Utility exited ' + code));
          });
          child.postMessage({
            id: 'init',
            init: true,
            model,
            helper: path.join(process.resourcesPath, 'native/VoxCue.Audio'),
          });
        });
      } finally {
        child.kill();
        await Promise.race([
          exited,
          require('node:timers/promises').setTimeout(10000, undefined, { ref: false })
            .then(() => { throw Error('Packaged speech utility did not exit'); }),
        ]);
      }
      const { KnowledgeHost } = require(
        app.getAppPath() + '/dist-electron/shared/electron/backend/knowledge/host.js',
      );
      const { extractLegacyDoc } = require(
        path.join(unpacked, 'dist-electron/shared/electron/backend/knowledge/legacyDoc.js'),
      );
      // Start a real packaged Worker before cancelling; a pre-aborted signal
      // would skip its creation and would not exercise retirement in this ASAR.
      const cancellation = new AbortController();
      const cancelledDoc = extractLegacyDoc(new Uint8Array(fixture.legacyDoc), cancellation.signal);
      cancellation.abort(new Error('Synthetic packaged DOC cancellation'));
      await assert.rejects(cancelledDoc, (error) => error === cancellation.signal.reason);
      const directory = path.join(app.getPath('userData'), 'rag');
      let knowledge = new KnowledgeHost(directory, models.ragModel);
      try {
        await knowledge.initialize();
        const signal = new AbortController().signal;
        const marker = 'sorting' + require('node:crypto').randomUUID().replaceAll('-', '');
        await knowledge.indexDocument(
          {
            documentId: 'fixture',
            baseId: 'fixture',
            name: 'fixture.md',
            bytes: Buffer.from(
              `## Sorting station\n\nThe sample named ${marker} belongs on the violet tray at the sorting station.`,
            ),
          },
          signal,
        );
        await knowledge.indexDocument(
          {
            documentId: 'pdf',
            baseId: 'fixture',
            name: 'fixture.pdf',
            bytes: new Uint8Array(fixture.pdf),
          },
          signal,
        );
        await knowledge.indexDocument(
          {
            documentId: 'docx',
            baseId: 'fixture',
            name: 'fixture.docx',
            bytes: new Uint8Array(fixture.docx),
          },
          signal,
        );
        const encoded = [
          {
            documentId: 'legacy-doc',
            name: 'legacy.doc',
            bytes: fixture.legacyDoc,
            query: 'pkglegacydocmarker',
            expected: ['生产 Worker 保留中文', '尾部参数 43'],
          },
          {
            documentId: 'gb18030-text',
            name: 'encoded.txt',
            bytes: fixture.gb18030,
            query: '机械臂',
            expected: ['传感器反馈控制机械臂', '这个系统支持中文和英文资料'],
          },
          {
            documentId: 'utf16-markdown',
            name: 'encoded.md',
            bytes: fixture.utf16Markdown,
            query: 'pkgutf16marker',
            expected: ['pkgutf16marker', '尾部参数为 52'],
          },
        ];
        for (const item of encoded)
          await knowledge.indexDocument(
            {
              documentId: item.documentId,
              baseId: 'fixture',
              name: item.name,
              bytes: new Uint8Array(item.bytes),
            },
            signal,
          );
        const checkEncodedRetrieval = async () => {
          for (const item of encoded) {
            const hits = await knowledge.search(item.query, 5, 'keyword', signal, 'fixture');
            const hit = hits.find((hit) => hit.documentId === item.documentId);
            assert.ok(hit, 'Packaged encoded document was not retrieved: ' + item.name);
            const content = await knowledge.getItem(hit.itemId);
            assert.ok(content, 'Packaged encoded document content is missing: ' + item.name);
            assert.equal(content.documentId, item.documentId);
            for (const expected of item.expected)
              assert.ok(
                content.content.includes(expected),
                'Packaged text was changed: ' + item.name,
              );
          }
        };
        await checkEncodedRetrieval();
        for (const mode of ['keyword', 'vector', 'hybrid'])
          assert.ok((await knowledge.search(marker + ' sorting station', 3, mode, signal))
            .some(hit => hit.documentId === 'fixture'));
        await knowledge.close();
        knowledge = new KnowledgeHost(directory, models.ragModel);
        assert.deepEqual(
          (await knowledge.listDocuments()).map((document) => document.documentId).sort(),
          ['fixture', 'pdf', 'docx', ...encoded.map((item) => item.documentId)].sort(),
          'Packaged restart must preserve every indexed format',
        );
        await checkEncodedRetrieval();
      } finally {
        await knowledge.close();
      }
      const { SpeechController } = require(path.join(unpacked, 'dist-electron/macos/electron/speech/controller.js'));
      const captureClock = new SpeechController(model, path.join(process.resourcesPath, 'native/VoxCue.Audio'), () => {}).adapter.captureClockNow;
      assert.ok(captureClock() > 0 && Number.isFinite(captureClock()), 'Packaged unmute clock must load without opening a device');
      const binding = require(
        path.join(process.resourcesPath, 'native/VoxCue.ScreenPermission.node'),
      );
      assert.equal(typeof binding.preflight, 'function');
      const { createMacUpdateDriver } = require(
        app.getAppPath() + '/dist-electron/macos/electron/updates/driver.js',
      );
      const driver = createMacUpdateDriver();
      await driver.dispose();
      assert.equal(app.isPackaged, true);
      assert.ok(fs.existsSync(path.join(app.getAppPath(), 'public/voxcue.png')));
      return [
        'packaged login',
        fixture.reuse
          ? 'authenticated local copies and offline model cache reuse'
          : 'thin package downloads and offline model cache reuse',
        'unknown component-root originals protected during deletion',
        'arm64 native bindings',
        'PDF/DOCX/DOC parsing and real DOC Worker cancellation/recovery',
        'GB18030 TXT and UTF-16LE Markdown exact text/retrieval across restart',
        'Paraformer Worker with packaged local AEC WASM',
        'speech utilityProcess and remote recognizer workers with bundled Silero',
        'offline E5/LanceDB keyword/vector/hybrid',
        'pinned Sparkle updater configuration',
      ];
    },
    {
      screenshotChecks: path.join(
        workspace.sharedRoot,
        'test/scripts/screenshot-worker-checks.cjs',
      ),
      remoteWorkers: path.join(workspace.platformRoot, 'test/scripts/remote-worker-checks.cjs'),
      remoteAudio: path.join(workspace.platformRoot, 'test/fixtures/remote-speech.wav'),
      pdf: Array.from(fixtures.pdf()),
      docx: Array.from(await fixtures.docx()),
      legacyDoc: Array.from(
        fixtures.doc(
          '封装旧版 DOC pkglegacydocmarker。\r生产 Worker 保留中文、English 及尾部参数 43。\r',
        ),
      ),
      // Fixed GB18030 text also covered by the shared text-encoding unit tests.
      gb18030: Array.from(
        Buffer.from(
          'd6aacab6bfe2cec4b5b5b1a3b4e6cfeec4bfbeadc0faa3acb4abb8d0c6f7b7b4c0a1bfd8d6c6bbfad0b5b1dba3accafdbeddb4a6c0edbde1b9fbd3c3d3dac3e6cad4d7bcb1b8a1a3d5e2b8f6cfb5cdb3d6a7b3d6d6d0cec4bacdd3a2cec4d7cac1cfa1a3',
          'hex',
        ),
      ),
      utf16Markdown: Array.from(
        Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from(
            '## 编码回归\n\npkgutf16marker 保留 Markdown 中文正文，尾部参数为 52。',
            'utf16le',
          ),
        ]),
      ),
      reuse: !!cacheSource,
    },
  );
  console.log('PASS: ' + checks.join(', '));
  assert.equal(
    await app.evaluate(() => {
      const require = process.getBuiltinModule('module').createRequire(process.resourcesPath + '/');
      return require('node:fs').existsSync(
        process.resourcesPath + '/native/VoxCue.SidebarGlass.node',
      );
    }),
    false,
    'Removed presentation binding must not ship',
  );
  await installUiAccount(app, { components: true, speech: true });
  // The real host starts with no account origin to keep telemetry offline.
  // Refresh the renderer after installing the synthetic account service.
  await page.reload();
  const mainPage = await connectUiAccount(app, page);
  const mobile = await app.evaluate(async ({ app, BrowserWindow }) => {
    const load = process
      .getBuiltinModule('module')
      .createRequire(app.getAppPath() + '/package.json');
    const base = app.getAppPath() + '/dist-electron/shared/electron/backend/remoteConnection';
    const assets = load(base + '/assets.js').createMobileAssets(app.getAppPath() + '/dist');
    const { RemoteConnectionService } = load(base + '/service.js');
    const service = new RemoteConnectionService({
      mobileAssets: assets,
      onState() {},
      onCommand: async () => {
        throw Error('No business commands in package asset verification');
      },
    });
    try {
      const state = await service.start();
      if (state.status !== 'waiting') throw Error(state.error || 'Packaged LAN service failed');
      const origin = state.addresses[0];
      const response = await fetch(origin);
      const html = await response.text();
      const references = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
      if (response.status !== 200 || references.length < 2)
        throw Error('Packaged mobile entry unavailable');
      for (const reference of references) {
        const target = new URL(reference, origin);
        if (
          target.origin !== origin ||
          !target.pathname.startsWith('/assets/') ||
          target.search ||
          target.hash
        )
          throw Error('Unexpected packaged mobile reference');
        const asset = await fetch(target);
        if (asset.status !== 200 || !(await asset.arrayBuffer()).byteLength)
          throw Error('Packaged mobile dependency unavailable');
      }
      const manifest = JSON.parse(
        await load('node:fs/promises').readFile(
          app.getAppPath() + '/dist/.vite/manifest.json',
          'utf8',
        ),
      );
      const visited = new Set(),
        files = new Set();
      function visit(key) {
        if (visited.has(key)) return;
        visited.add(key);
        const chunk = manifest[key];
        for (const file of [chunk.file, ...(chunk.css ?? []), ...(chunk.assets ?? [])])
          files.add(file);
        for (const dependency of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])])
          visit(dependency);
      }
      visit('mobile.html');
      for (const file of files)
        if (!(await assets.read('/' + file))?.body.length)
          throw Error('Incomplete packaged mobile closure');
      const assetCheck = {
        files: files.size,
        state: service.state().status,
        denied: await Promise.all(
          ['/index.html', '/package.json', '/.vite/manifest.json'].map(
            async (file) => (await fetch(origin + file)).status,
          ),
        ),
      };
      const phone = new BrowserWindow({
        width: 390,
        height: 844,
        webPreferences: {
          partition: 'voxcue-package-mobile',
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      try {
        phone.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        phone.webContents.on('will-navigate', event => event.preventDefault());
        await phone.loadURL(service.pairing().url);
        const evaluate = (script) => phone.webContents.executeJavaScript(script);
        const waitFor = async (read, label) => {
          const deadline = Date.now() + 10000;
          do {
            const result = await read();
            if (result) return result;
            await new Promise(resolve => setTimeout(resolve, 25));
          } while (Date.now() < deadline);
          throw Error('Packaged mobile pairing timed out at ' + label);
        };
        if (await evaluate('navigator.onLine')) throw Error('Expected the guest without an internet route');
        await waitFor(() => evaluate("!!document.querySelector('.mobile-connect:not(:disabled)')"), 'connect button');
        await evaluate("document.querySelector('.mobile-connect').click()");
        const code = await waitFor(() => evaluate("document.querySelector('.mobile-pairing-code')?.textContent"), 'phone code');
        await waitFor(() => service.pending?.socket, 'authenticated socket');
        const pending = service.state().pending;
        if (!pending || !/^\d{6}$/.test(pending.code) || pending.code !== code.replace(/\s/g, ''))
          throw Error('Phone and desktop pairing codes differ');
        const approved = service.approve(pending.id).status;
        await waitFor(() => evaluate("!!document.querySelector('.mobile-connection-state.is-connected')"), 'approval on phone');
        return { ...assetCheck, approved, online: await evaluate('navigator.onLine') };
      } finally {
        phone.destroy();
      }
    } finally {
      await service.disconnect();
    }
  });
  assert.ok(mobile.files >= 2);
  assert.deepEqual(mobile.denied, [404, 404, 404]);
  assert.equal(mobile.state, 'waiting', 'Loading assets does not bypass pairing approval');
  assert.equal(mobile.approved, 'connected');
  assert.equal(mobile.online, false);
  console.log(
    'PASS: final ASAR mobile assets and approved LAN WebSocket pairing without internet; private desktop files denied.',
  );
  {
    await mainPage.waitForFunction(() =>
      document.documentElement.classList.contains('web-materials'),
    );
    assert.equal(await mainPage.evaluate(() => 'setContentControls' in window.desktop), false);
    const start = await mainPage
      .getByRole('button', { name: '开始面试', exact: true })
      .boundingBox();
    const toolbar = await mainPage.locator('.page-toolbar').boundingBox();
    assert.equal(start.height, 36);
    assert.ok(Math.abs(start.y + start.height / 2 - toolbar.y - toolbar.height / 2) < 1);
    const composer = mainPage;
    const input = composer.getByRole('textbox', { name: '聊天消息', exact: true });
    await input.fill('Packaged shared UI regression');
    assert.equal(await input.evaluate((node) => getComputedStyle(node).fontSize), '14px');
    assert.equal(
      await composer
        .locator('.chat-composer .composer')
        .evaluate((node) => getComputedStyle(node).borderRadius),
      '40px',
    );
    await composer.getByRole('button', { name: '发送消息', exact: true }).click();
    await mainPage.locator('.chat-message.assistant').waitFor();
    const marker = mainPage.locator('.sidebar-selection-indicator');
    await marker.and(mainPage.locator('[data-visible="true"]')).waitFor();
    assert.equal(await marker.count(), 1);
    const selection = await marker.evaluate(async (node) => {
      await Promise.allSettled(node.getAnimations().map((animation) => animation.finished));
      const row = document.querySelector('.conversation-row.active').getBoundingClientRect();
      const bounds = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        radius: style.borderRadius,
        round: /^(round|superellipse\(1\))$/.test(style.getPropertyValue('corner-shape')),
        width: bounds.width,
        height: bounds.height,
        offset: bounds.left - row.left,
        centered: Math.abs(bounds.top + bounds.height / 2 - row.top - row.height / 2) <= 1 / 64,
        opacity: style.opacity,
        ariaHidden: node.getAttribute('aria-hidden'),
      };
    });
    assert.deepEqual(selection, {
      radius: '999px',
      round: true,
      width: 3,
      height: 18,
      offset: 3,
      centered: true,
      opacity: '1',
      ariaHidden: 'true',
    });
    console.log(
      'PASS: final package uses shared controls, aligned toolbar, 40px composer, synthetic chat and capsule marker.',
    );
  }
} finally {
  releaseDesktop();
  await closeUiApp(app);
}

if (cacheSource)
  for (const pkg of cachedPackages)
    await verifyCachedComponent(componentLocation(path.resolve(cacheSource), pkg), pkg);

if (installArchive && cacheSource) {
  const qwen = packagesFor(process.platform, process.arch).find(pkg => pkg.id === 'qwen');
  assert.ok(qwen, 'Packaged Mac Qwen component is missing from the catalog');
  const modelRoot = path.join(testRoot, 'qwen-component');
  await stageModelFixtures(path.resolve(cacheSource), modelRoot, [qwen], componentLocation);
  const model = path.join(componentLocation(modelRoot, qwen), 'files', qwen.directory);
  const check = spawnSync(process.execPath, [
    path.join(workspace.platformRoot, 'test/scripts/qwen-native-smoke.mjs'), model, bundle,
  ], { stdio: 'inherit', timeout: 12 * 60_000 });
  if (check.error) throw check.error;
  assert.equal(check.status, 0, 'Final signed Qwen runtime must transcribe synthetic audio');
}

if (installArchive) await checkUpgrades(path.join(profile, 'artifact-components'));

async function checkUpgrades(cache) {
  const failures = [];
  for (const fromVersion of upgradeVersions) {
    try {
      await verifyPreviousVersionData({
        zip,
        cache,
        update,
        nativeFile: path.join(resources, 'native/VoxCue.Updater.node'),
        fromVersion,
      });
    } catch (error) {
      console.error(`FAIL: archived ${fromVersion} upgrade:`, error);
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Archived upgrade acceptance failed');
}
