import { assertUiIcon } from '../../../shared/test/scripts/assert-ui-icon.mjs';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import workspace from '../../../shared/scripts/workspace.mjs';
import { requireGuestIsolation } from './guest-isolation.mjs';
import { launchGuestAsar } from './guest-asar-host.mjs';
import { verifyLocalApp } from '../../scripts/development-signing.mjs';
import { verifyBundledProviderRuntimes } from '../../scripts/worker-asar.mjs';
import {
  connectUiAccount,
  installUiAccount,
  closeUiApp,
} from '../../../shared/test/scripts/install-ui-account.mjs';
import { stageModelFixtures } from '../../../shared/test/scripts/model-fixtures.mjs';
import { verifyCachedComponent } from '../../../shared/test/scripts/verify-model-cache.mjs';
import { checkComponentReadiness, checkComponentRemoval, componentTempDirectory } from './component-readiness-smoke.mjs';
import { waitForAsync } from '../../../shared/test/scripts/wait-for-async.mjs';
import { readFile, mkdir, lstat, rename, access } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
await requireGuestIsolation();
const require = workspace.platformRequire;
const asar = await import(require.resolve('@electron/asar'));
const version = require(path.join(workspace.platformRoot, 'package.json')).version;
const release =
  process.env.VOXCUE_TEST_RELEASE_DIR || path.join(workspace.platformRoot, 'release', version);
const installed = path.join(testRoot, 'bundle');
await mkdir(installed);
execFileSync('/usr/bin/ditto', [
  '-x',
  '-k',
  path.join(release, `VoxCue-${version}-arm64.zip`),
  installed,
]);
const bundle = path.join(installed, 'VoxCue.app');
verifyLocalApp(
  bundle,
  require(path.join(workspace.platformRoot, 'local-signing-public.json')),
  'com.voxcue.app',
);
assert.equal(
  execFileSync(
    '/usr/libexec/PlistBuddy',
    ['-c', 'Print :LSMinimumSystemVersion', path.join(bundle, 'Contents/Info.plist')],
    { encoding: 'utf8' },
  ).trim(),
  '14.2',
);
const resources = path.join(bundle, 'Contents/Resources');
assert.equal(
  await access(path.join(resources, 'native/VoxCue.SidebarGlass.node')).then(
    () => true,
    () => false,
  ),
  false,
  'The removed native presentation binding must not ship',
);
const { metal } = JSON.parse(
  execFileSync(path.join(resources, 'native/qwen/voxcue-qwen'), ['metal-check'], {
    encoding: 'utf8',
  }),
);
assert.equal(typeof metal, 'boolean');
const archive = path.join(resources, 'app.asar');
const entries = asar.listPackage(archive);
assert.ok(entries.includes('/public/voxcue.icns'));
assert.ok(!entries.some(name => name.startsWith('/public/sf-symbols/')));
assert.ok(!entries.some((name) => /node_modules\/onnxruntime-web(?:\/|$)/.test(name)));
assert.ok(entries.includes('/dist-electron/shared/electron/backend/copilot/runtime.js'));
await verifyBundledProviderRuntimes(archive);
assert.ok(entries.some((name) => name.includes('/onnxruntime-node/')));
assert.ok(entries.some((name) => name.includes('/adm-zip/')));
assert.equal(await lstat(path.join(resources, 'models')).catch(() => null), null);
assert.equal(
  JSON.parse(await readFile(path.join(resources, 'voxcue-components.json'), 'utf8')).schemaVersion,
  1,
);
console.log(
  'PASS: temporary signed Mac application contains Copilot and Node CPU dependencies and excludes models and ONNX Web.',
);
const profile = path.join(testRoot, 'VoxCue');
let activeBundle = bundle;
const componentTemp = componentTempDirectory();
for (const directory of ['profile', 'home'])
  await mkdir(path.join(testRoot, directory), { recursive: true });
const launch = () =>
  launchGuestAsar(activeBundle, {
    env: {
      ...process.env,
      COPILOT_TEST_USER_DATA: profile,
      VITE_DEV_SERVER_URL: '',
      CFFIXED_USER_HOME: path.join(testRoot, 'home'),
      XDG_CACHE_HOME: path.join(testRoot, 'cache'),
      XDG_STATE_HOME: path.join(testRoot, 'state'),
      TMPDIR: componentTemp,
    },
  });
const cacheSource = process.env.VOXCUE_TEST_COMPONENT_CACHE;
const startMissing = !cacheSource || process.argv.includes('--missing-components');
const { packagesFor } = require(
  path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/components/catalog.js'),
);
const { componentLocation } = require(
  path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/components/service.js'),
);
const cachedPackages = packagesFor(process.platform, process.arch).filter((pkg) => !pkg.optional);
const qwenPackage = packagesFor(process.platform, process.arch).find(pkg => pkg.id === 'qwen');
if (!startMissing && qwenPackage) cachedPackages.push(qwenPackage);
const stage = packages => stageModelFixtures(
  path.resolve(cacheSource), path.join(profile, 'component-cache'), packages, componentLocation,
);
if (!startMissing) await stage(cachedPackages);
if (!startMissing && qwenPackage) {
  const { componentPaths } = require(path.join(workspace.platformRoot,
    'dist-electron/shared/electron/backend/components/service.js'));
  process.env.VOXCUE_TEST_QWEN_MODELS = componentPaths(
    path.join(profile, 'component-cache'), packagesFor(process.platform, process.arch),
  ).qwenModels;
}
let application = await launch();
let installation;
try {
  let page = await application.firstWindow();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByRole('heading', { name: '登录 VoxCue', exact: true }).waitFor();
  assert.equal(await page.getByLabel('邮箱', { exact: true }).count(), 1);
  assert.equal(
    await page.getByRole('button', { name: /使用 ChatGPT|使用 GitHub Copilot/ }).count(),
    0,
  );
  assert.equal(await page.evaluate(() => Object.hasOwn(window.desktop, 'signInWithCopilot')), true);
  await installUiAccount(application);
  await application.evaluate(({ session }) => {
    globalThis.componentRequests = [];
    const componentSession = session.fromPartition('voxcue-components');
    componentSession.webRequest.onBeforeRequest((details, callback) => {
      globalThis.componentRequests.push(details.url);
      callback({});
    });
    const fetch = componentSession.fetch.bind(componentSession);
    const inspected = new Promise((resolve) => {
      globalThis.releaseComponentDownload = resolve;
    });
    componentSession.fetch = async (url, options) => {
      const response = await fetch(url, options);
      if (!String(url).endsWith('/VoxCue-Models-RAG-1.0.0.zip') || !response.body) return response;
      // Keep real bytes pending until hover/theme assertions finish. A fixed
      // delay races both a fast CDN and a busy GUI and can hide the control.
      // Requests, headers, archive data and production checksum verification stay real.
      const reader = response.body.getReader();
      let first = true;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            if (!first) await inspected;
            first = false;
            const chunk = await reader.read();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          },
          cancel(reason) {
            return reader.cancel(reason);
          },
        }),
        { status: response.status, statusText: response.statusText, headers: response.headers },
      );
    };
  });
  const main = await connectUiAccount(application, page);
  page = main;
  await page.getByRole('button', { name: '用户菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const aiSettings = page.getByRole('dialog', { name: '设置', exact: true });
  await aiSettings
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: 'AI 服务', exact: true })
    .click();
  await aiSettings.getByRole('heading', { name: 'AI 服务', exact: true }).waitFor();
  await assertUiIcon(aiSettings.getByRole('button', { name: '关闭设置', exact: true }), 'Dismiss24Regular', 16);
  await page.waitForFunction(() => !document.documentElement.dataset.viewDirection);
  assert.equal(await aiSettings.locator('.ai-service-label img.service-brand-icon').count(), 2);
  for (const [provider, actions] of [
    ['ChatGPT', ['禁用', '退出登录']],
    ['GitHub Copilot', ['登录']],
  ]) {
    const row = aiSettings.locator('.ai-service-row').filter({
      has: page.getByText(provider, { exact: true }),
    });
    for (const action of actions)
      await row.getByRole('button', { name: action, exact: true }).waitFor();
  }
  for (const image of await aiSettings.locator('.ai-service-label img.service-brand-icon').all()) {
    await image.evaluate((image) => image.decode());
    assert.ok(await image.evaluate((image) => image.complete && image.naturalWidth > 0));
  }
  await aiSettings.getByRole('button', { name: '关闭设置', exact: true }).click();

  page.setDefaultTimeout(15000);
  page.on('pageerror', (error) => errors.push(error.message));
  await checkComponentReadiness(application, page, {
    startMissing,
    stageComponent: cacheSource ? id => stage(cachedPackages.filter(pkg => pkg.id === id)) : undefined,
  });
  const searches = await page.evaluate(async () => {
    const marker = 'packing' + crypto.randomUUID().replaceAll('-', '');
    const indexed = await window.desktop.knowledge({
      op: 'import',
      requestId: 'index-probe',
      documentId: 'fixture',
      baseId: 'fixture',
      name: 'fixture.md',
      bytes: new TextEncoder().encode(
        `## Packing station\n\nThe sample named ${marker} uses a violet tray at the packing station.`,
      ),
    });
    if (!indexed.ok) throw Error(indexed.error);
    const counts = [];
    for (const mode of ['keyword', 'vector', 'hybrid']) {
      const result = await window.desktop.knowledge({
        op: 'search',
        requestId: 'search-' + mode,
        query: marker + ' packing station',
        topK: 3,
        mode,
        baseId: 'fixture',
      });
      if (!result.ok || !Array.isArray(result.value)) throw Error('Synthetic RAG search failed');
      counts.push(result.value.filter(hit => hit.documentId === 'fixture').length);
    }
    return counts;
  });
  assert.ok(searches.every((count) => count > 0));
  await application.evaluate(async ({ app }) => {
    const require = process
      .getBuiltinModule('module')
      .createRequire(app.getAppPath() + '/package.json');
    const path = require('node:path');
    const { componentPaths } = require(
      app.getAppPath() + '/dist-electron/shared/electron/backend/components/service.js',
    );
    const { packagesFor } = require(
      app.getAppPath() + '/dist-electron/shared/electron/backend/components/catalog.js',
    );
    const models = componentPaths(
      path.join(app.getPath('userData'), 'component-cache'),
      packagesFor(process.platform, process.arch),
    );
    const { Worker } = require('node:worker_threads');
    const worker = new Worker(
      path.join(
        app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'),
        'dist-electron/shared/electron/backend/speech/worker.js',
      ),
    );
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Cached ASR initialization timeout')), 45000);
        worker.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        worker.on('message', (message) => {
          if (message.error) {
            clearTimeout(timer);
            reject(Error(message.error));
          } else if (message.ready)
            worker.postMessage({
              op: 'audio',
              source: 'system',
              samples: new Float32Array(16000),
              rate: 16000,
              timestamp: Date.now(),
              sequence: 1,
              ms: 1000,
            });
          else if (message.ack === 1)
            worker.postMessage({ op: 'flush', reason: 'stop', id: 'probe' });
          else if (message.flushed === 'probe') {
            clearTimeout(timer);
            resolve();
          }
        });
        worker.postMessage({ op: 'init', directory: models.speechModels });
      });
    } finally {
      await worker.terminate();
    }
  });
  assert.deepEqual(errors, []);
  if (process.env.VOXCUE_TEST_QWEN_MODELS) {
    const inferenceDevice = metal ? 'metal' : 'cpu';
    if (!metal) console.log('PENDING: the guest exposes no Metal device; checking the packaged Qwen CPU Worker.');
    await application.evaluate(async ({ app }, { directory, inferenceDevice }) => {
      if (!directory.includes('/voxcue-test-run-'))
        throw Error('Qwen package smoke requires temporary verified models');
      const path = process.getBuiltinModule('path');
      const { Worker } = process.getBuiltinModule('worker_threads');
      const worker = new Worker(
        path.join(
          app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'),
          'dist-electron/shared/electron/backend/speech/worker.js',
        ),
      );
      try {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('Packaged Qwen Worker timeout')), 180000);
          worker.once('error', reject);
          worker.on('message', (message) => {
            if (message.error) {
              clearTimeout(timer);
              reject(Error(message.error));
            } else if (message.ready) {
              const expectedChunkMs = inferenceDevice === 'metal' ? 500 : 1000;
              if (message.chunkMs !== expectedChunkMs || message.alignmentDevice !== 'cpu') {
                clearTimeout(timer);
                reject(Error(`Invalid packaged ${inferenceDevice} metadata`));
                return;
              }
              worker.postMessage({
                op: 'audio',
                source: 'system',
                samples: new Float32Array(16000),
                rate: 16000,
                timestamp: 1000,
                sequence: 1,
                ms: 1000,
              });
            } else if (message.ack === 1)
              worker.postMessage({ op: 'flush', reason: 'stop', id: 'qwen-flush' });
            else if (message.flushed === 'qwen-flush')
              worker.postMessage({ op: 'close', id: 'qwen-close' });
            else if (message.closed === 'qwen-close') {
              clearTimeout(timer);
              resolve();
            }
          });
          worker.postMessage({
            op: 'init',
            directory,
            speechModel: 'qwen',
            inferenceDevice,
            runtimeFile: path.join(process.resourcesPath, 'native/qwen/voxcue-qwen'),
          });
        });
      } finally {
        await worker.terminate();
      }
    }, { directory: process.env.VOXCUE_TEST_QWEN_MODELS, inferenceDevice });
    console.log(
      `PASS: temporary signed application loads Qwen ${inferenceDevice} with CPU alignment through the production ASAR Worker and closes the actual native child.`,
    );
  }
  console.log(
    'PASS: downloaded cache drives real offline E5/LanceDB searches and Paraformer Worker synthetic silence.',
  );
  if (startMissing && cacheSource) {
    const pkg = cachedPackages.find(item => item.id === 'rag');
    const folder = componentLocation(path.join(profile, 'component-cache'), pkg);
    await checkComponentRemoval(application, page, folder, () => stage([pkg]));
  }
  await closeUiApp(application);
  installation = JSON.parse(
    await readFile(path.join(profile, 'telemetry-installation.json'), 'utf8'),
  );
  const initialQueue = JSON.parse(
    await readFile(path.join(profile, 'telemetry-queue.json'), 'utf8'),
  );
  assert.equal(
    initialQueue.attempts,
    0,
    'Ordinary packaged fixtures must never upload synthetic statistics',
  );
  assert.ok(initialQueue.events.some((event) => event.data.type === 'app_ready'));
  await mkdir(path.join(testRoot, 'upgraded'));
  activeBundle = path.join(testRoot, 'upgraded/VoxCue.app');
  await rename(bundle, activeBundle);
  application = await launch();
  await application.evaluate(({ session }) => {
    globalThis.componentRequests = [];
    session.fromPartition('voxcue-components').webRequest.onBeforeRequest((details, callback) => {
      globalThis.componentRequests.push(details.url);
      callback({ cancel: true });
    });
  });
  page = await application.firstWindow();
  await waitForAsync(
    page,
    async () => (await window.desktop.components({ op: 'status' })).phase === 'ready',
    undefined,
    { timeout: 30000 },
  );
  assert.deepEqual(await application.evaluate(() => globalThis.componentRequests), []);
  console.log(
    'PASS: replacement/relocation and offline restart reuse the verified model cache without requests.',
  );
} finally {
  await closeUiApp(application).catch(() => application.close());
}
assert.deepEqual(
  JSON.parse(await readFile(path.join(profile, 'telemetry-installation.json'), 'utf8')),
  installation,
);
const finalQueue = JSON.parse(await readFile(path.join(profile, 'telemetry-queue.json'), 'utf8'));
assert.equal(finalQueue.attempts, 0);
assert.ok(
  finalQueue.events.every(
    (event) =>
      event.platform === 'macos' &&
      event.version === require('./package.json').version &&
      event.installationId === installation.installationId,
  ),
);
assert.ok(
  new Set(
    finalQueue.events
      .filter((event) => event.data.type === 'app_ready')
      .map((event) => event.runId),
  ).size >= 2,
);
assert.doesNotMatch(JSON.stringify(finalQueue), /identityProof|userId|accessToken/);
console.log(
  'PASS: formal Mac package persists private v2 events, retains installation across relocation/restart and makes zero upload attempts',
);
if (cacheSource)
  for (const pkg of cachedPackages)
    await verifyCachedComponent(componentLocation(path.resolve(cacheSource), pkg), pkg);
console.log(
  'Temporary application, profile, downloaded components and screenshots are not retained.',
);
