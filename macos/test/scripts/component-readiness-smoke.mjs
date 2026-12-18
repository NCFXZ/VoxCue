import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile, unlink, lstat } from 'node:fs/promises';
import workspace from '../../../shared/scripts/workspace.mjs';
import { assertDownloadButton } from '../../../shared/test/scripts/assert-download-button.mjs';
import { waitForAsync } from '../../../shared/test/scripts/wait-for-async.mjs';
import { testRoot, electron } from '../../../shared/test/scripts/test-workspace.mjs';
import { offlineElectronEntry } from '../../../shared/test/scripts/offline-electron-entry.mjs';
import { connectUiAccount, installUiAccount, closeUiApp } from '../../../shared/test/scripts/install-ui-account.mjs';
import { stageModelFixtures } from '../../../shared/test/scripts/model-fixtures.mjs';
import { publicModelCache } from '../../../shared/scripts/public-model-cache.mjs';

// The Darwin Unix socket path for a component lease includes a 36-byte
// filename. A TMPDIR nested below the default testRoot can exceed sun_path.
export function componentTempDirectory() {
  const dir = mkdtempSync('/private/tmp/voxcue-components-');
  const original = lstatSync(dir);
  process.once('exit', () => {
    // test-workspace retains its root when a child has not exited yet.
    if (lstatSync(testRoot, { throwIfNoEntry: false })) return;
    const current = lstatSync(dir, { throwIfNoEntry: false });
    if (current?.isDirectory() && current.dev === original.dev && current.ino === original.ino &&
        current.uid === process.getuid() && current.birthtimeMs === original.birthtimeMs)
      rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export async function checkComponentReadiness(application, page, { startMissing, stageComponent }) {
  const start = page.getByRole('button', { name: '开始面试', exact: true });
  await start.waitFor();
  const notices = page.locator('.chat-settings-notices');
  const speechNotice = notices.getByRole('complementary', { name: '语音组件提示', exact: true });
  const ragNotice = notices.getByRole('complementary', { name: '知识库组件提示', exact: true });
  if (startMissing) {
    assert.equal(await start.isDisabled(), true);
    assert.deepEqual(await application.evaluate(() => globalThis.componentRequests), []);
    await speechNotice.getByText('语音识别组件未下载，请下载本机组件，或设置语音 API／自建服务器。', { exact: true }).waitFor();
    await ragNotice.getByText('知识库检索组件未下载，请在设置中下载或查看进度', { exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '下载', exact: true }).count(), 0);
    await ragNotice.getByRole('button', { name: '前往设置' }).click();
    const settings = page.getByRole('dialog', { name: '设置', exact: true });
    await settings.getByRole('heading', { name: '本地组件', exact: true }).waitFor();
    const ragHighlight = settings.locator('[data-settings-target="rag"][data-location-highlight]');
    await ragHighlight.waitFor();
    assert.equal(await settings.locator('.component-row').count(), 3);
    for (const dark of [false, true]) {
      await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), dark);
      assert.ok(
        await settings.locator('.components-panel').evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
        }),
      );
      await page.screenshot(); // Buffer only, never written.
    }
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
    const blocked = await page.evaluate(async () => {
      try {
        await window.desktop.openInterview({
          mode: 'local',
          options: { sources: ['system'], speechModel: 'paraformer', inferenceDevice: 'cpu' },
          autoAnswer: true,
          aiEnabled: false,
          modelId: '',
          effort: 'auto',
        });
        return false;
      } catch (error) {
        return String(error).includes('轻量语音识别尚未就绪');
      }
    });
    assert.equal(blocked, true);
    await page.getByRole('button', { name: '知识库', exact: true }).click();
    const createKnowledge = page
      .locator('.knowledge-page')
      .getByRole('button', { name: '创建知识库', exact: true });
    await createKnowledge.first().waitFor();
    for (const button of await createKnowledge.all()) assert.equal(await button.isDisabled(), true);
    await page
      .locator('.management-container').getByRole('complementary', { name: '知识库组件提示' })
      .getByRole('button', { name: '前往设置' })
      .click();
    await settings.getByRole('heading', { name: '本地组件', exact: true }).waitFor();
    await ragHighlight.waitFor();
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
    await page.getByRole('button', { name: '新对话', exact: true }).click();
    await page.getByRole('button', { name: '个人信息', exact: true }).click();
    const personal = page.getByRole('complementary', { name: '个人信息' });
    const knowledgeSection = personal.locator('details[aria-label="面试知识库"]');
    assert.equal(await knowledgeSection.getAttribute('open'), null);
    await knowledgeSection.locator(':scope > summary').click();
    assert.equal(
      await personal.getByRole('button', { name: '面试知识库', exact: true }).isDisabled(),
      true,
    );
    await knowledgeSection.locator('.profile-knowledge-help').getByRole('button', { name: '前往设置' }).click();
    await settings.getByRole('heading', { name: '本地组件', exact: true }).waitFor();
    await ragHighlight.waitFor();
    const rag = settings.locator('.component-row[data-component-id="rag"]');
    // The disconnected guest verifies each authenticated public cache on the normal
    // download button's preflight, after the empty-profile shortcuts have run.
    if (stageComponent) await stageComponent('rag');
    await rag.getByRole('button', { name: '下载', exact: true }).click();
    if (!stageComponent) {
      try {
        await assertDownloadButton(page, rag.locator('.download-button'));
      } finally {
        await application.evaluate(() => globalThis.releaseComponentDownload());
      }
    }
    await waitForAsync(
      page,
      async () =>
        (await window.desktop.components({ op: 'status' })).items.find((item) => item.id === 'rag')
          .phase === 'ready',
      undefined,
      { timeout: 180000 },
    );
    await rag.locator('.component-ready-actions').waitFor();
    assert.match(await rag.innerText(), /85\.0 MB/);
    assert.doesNotMatch(await settings.innerText(), /MiB/);
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
    await page.waitForFunction(
      () => !document.querySelector('[aria-label="面试知识库"].choice-trigger')?.disabled,
    );
    assert.equal(
      await personal.getByRole('button', { name: '面试知识库', exact: true }).isEnabled(),
      true,
    );
    await page.getByRole('button', { name: '个人信息', exact: true }).click();
    await personal.waitFor({ state: 'hidden' });
    await ragNotice.waitFor({ state: 'detached' });
    await speechNotice.getByRole('button', { name: '前往设置', exact: true }).click();
    await settings.getByRole('heading', { name: '语音服务', exact: true }).waitFor();
    assert.equal(await settings.getByRole('radio', { name: '本机模型', exact: true }).getAttribute('aria-checked'), 'true');
    const speech = settings.locator('.component-row[data-component-id="speech"]');
    if (stageComponent) await stageComponent('speech');
    await speech.getByRole('button', { name: '下载', exact: true }).click();
    await waitForAsync(
      page,
      async () => (await window.desktop.components({ op: 'status' })).phase === 'ready',
      undefined,
      { timeout: 180000 },
    );
    await speech.locator('.component-ready-actions').waitFor();
    await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
    assert.equal(await start.isEnabled(), true);
    await speechNotice.waitFor({ state: 'detached' });
    assert.equal(await ragNotice.count(), 0);
    await page.getByRole('button', { name: '知识库', exact: true }).click();
    assert.equal(await createKnowledge.first().isEnabled(), true);
    const state = await page.evaluate(() => window.desktop.components({ op: 'status' }));
    assert.equal(state.phase, 'ready');
    assert.deepEqual(Object.fromEntries(state.items.map((item) => [item.id, item.phase])), {
      speech: 'ready',
      rag: 'ready',
      qwen: 'pending',
    });
    assert.equal(state.items.find((item) => item.id === 'qwen').optional, true);
    const requests = await application.evaluate(() => globalThis.componentRequests);
    if (stageComponent) assert.deepEqual(requests, []);
    else {
      for (const name of ['VoxCue-Models-Speech-1.0.0.zip', 'VoxCue-Models-RAG-1.0.0.zip'])
        assert.equal(
          requests.filter(
            (url) =>
              url.startsWith('https://github.com/NCPub/VoxCue-release/releases/download/') &&
              url.endsWith('/' + name),
          ).length,
          1,
        );
    }
    assert.ok(requests.every((url) => !url.includes('copilot')));
    console.log(
      'PASS: missing components, separate notices, three knowledge shortcuts, speech settings, model validation and interview readiness.',
    );
  } else {
    await waitForAsync(
      page,
      async () => (await window.desktop.components({ op: 'status' })).phase === 'ready',
      undefined,
      { timeout: 30000 },
    );
    assert.equal(await start.isEnabled(), true);
    assert.equal(await ragNotice.count(), 0);
    assert.equal(await speechNotice.count(), 0);
    assert.deepEqual(await application.evaluate(() => globalThis.componentRequests), []);
    console.log(
      'PASS: authenticated model cache is ready at startup without download requests or missing-component notices.',
    );
  }
}

export async function checkComponentRemoval(application, page, folder, stageRag) {
  const original = path.join(folder, 'synthetic-original');
  await writeFile(original, 'protected component fixture', { flag: 'wx' });
  const remove = () => page.evaluate(() => window.desktop.components({ op: 'remove', id: 'rag' }));
  const protectedState = await remove();
  assert.equal(protectedState.phase, 'error');
  assert.equal(protectedState.error, '组件删除失败，请检查文件占用与目录权限后重试。');
  assert.equal(protectedState.items.find(item => item.id === 'rag')?.phase, 'ready');
  assert.equal(await readFile(original, 'utf8'), 'protected component fixture');
  await unlink(original);
  // Restoring 'ready' after the protected file triggers the desktop's knowledge reconciliation.
  // Let the renderer apply the event, then await the same real catalog read before trying removal.
  const knowledge = await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return window.desktop.knowledge({ op: 'status' });
  });
  assert.equal(knowledge.ok, true);
  assert.equal(knowledge.value.modelReady, true);
  const retry = await remove();
  if (retry.phase !== 'needed') {
    const entries = await readdir(folder).catch(error => [error.code]);
    assert.fail('Component removal retry: ' + JSON.stringify({
      phase: retry.phase, error: retry.error, rag: retry.items.find(item => item.id === 'rag')?.phase, entries,
    }));
  }
  await assert.rejects(lstat(folder), { code: 'ENOENT' });
  await stageRag();
  assert.equal((await page.evaluate(() => window.desktop.components({ op: 'download', id: 'rag' }))).phase, 'ready');
  assert.deepEqual(await application.evaluate(() => globalThis.componentRequests), []);
  console.log('PASS: component removal protects an unknown original, retries and revalidates the restored public model cache offline.');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const compiled = path.join(workspace.platformRoot, 'dist-electron/shared/electron/backend/components');
  const { packagesFor } = workspace.platformRequire(path.join(compiled, 'catalog.js'));
  const { componentLocation } = workspace.platformRequire(path.join(compiled, 'service.js'));
  const required = packagesFor(process.platform, process.arch).filter(pkg => !pkg.optional);
  const cache = path.resolve(process.env.VOXCUE_TEST_COMPONENT_CACHE || publicModelCache('components'));
  for (const startMissing of [true, false]) {
    const root = path.join(testRoot, startMissing ? 'missing' : 'ready');
    const profile = path.join(root, 'profile');
    const stageComponent = id => stageModelFixtures(cache, path.join(profile, 'component-cache'),
      required.filter(pkg => pkg.id === id), componentLocation);
    for (const folder of ['home', 'profile']) await mkdir(path.join(root, folder), { recursive: true });
    if (!startMissing) for (const pkg of required) await stageComponent(pkg.id);
    const app = await electron.launch({
      args: [await offlineElectronEntry()],
      env: {
        ...process.env, COPILOT_TEST_USER_DATA: profile, VITE_DEV_SERVER_URL: '', ELECTRON_RUN_AS_NODE: undefined,
        HOME: path.join(root, 'home'), CFFIXED_USER_HOME: path.join(root, 'home'), TMPDIR: componentTempDirectory(),
      },
    });
    try {
      const login = await app.firstWindow();
      await installUiAccount(app);
      await app.evaluate(({ session }) => {
        globalThis.componentRequests = [];
        const transport = session.fromPartition('voxcue-components');
        transport.fetch = async url => {
          globalThis.componentRequests.push(String(url));
          throw Error('The offline component cache fixture forbids downloads');
        };
      });
      const page = await connectUiAccount(app, login);
      await checkComponentReadiness(app, page, { startMissing, stageComponent });
      if (startMissing) {
        const pkg = required.find(item => item.id === 'rag');
        const folder = componentLocation(path.join(profile, 'component-cache'), pkg);
        await checkComponentRemoval(app, page, folder, () => stageComponent('rag'));
      }
    } finally {
      await closeUiApp(app).catch(() => app.close());
    }
  }
}
