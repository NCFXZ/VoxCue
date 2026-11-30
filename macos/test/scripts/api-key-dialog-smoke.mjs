import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import workspace from '../../../shared/scripts/workspace.mjs';
import { testRoot, electron } from '../../../shared/test/scripts/test-workspace.mjs';
import { closeUiApp, enterPrimaryUiAccount, focusUiWindow, installUiAccount } from '../../../shared/test/scripts/install-ui-account.mjs';
import { requireUnlockedDesktop } from './desktop-session.mjs';
import { buildSecureInputFixture } from './secure-input-fixture.mjs';

// Real React dialog, IPC and AppKit editor; only account, credential storage and
// provider HTTP are the existing explicit offline fixtures. An explicit input
// port opts into SecureInput only; ordinary GUI fixtures still disable all
// production native/credential ports. No Keychain is used.
requireUnlockedDesktop();
const entry = path.join(testRoot, 'api-key-dialog.cjs');
await writeFile(entry, `
const {app, BrowserWindow} = require('electron');
const root = ${JSON.stringify(workspace.platformRoot)};
app.setAppPath(root);
const ipc = require(root + '/dist-electron/shared/electron/ipc/apiConnections.js');
const register = ipc.registerApiConnectionIpc;
require(${JSON.stringify(fileURLToPath(new URL('../../../shared/test/fixtures/api-interactive-preview.cjs', import.meta.url)))}).install(root, app.getPath('userData'));
${buildSecureInputFixture()}
const {apiProviders} = require(root + '/dist-electron/shared/electron/contracts/apiConnections.js');
const {speechApiProviders} = require(root + '/dist-electron/shared/electron/contracts/speechApi.js');
const load = name => require(root + '/dist-electron/shared/electron/backend/' + name + '.js');
const verify = async (key, fields = {}) => {
  if (key !== 'synthetic-api-key') throw Error('Unexpected synthetic input');
  if (globalThis.verification) throw Error('Overlapping synthetic verifications');
  await new Promise(resolve => { globalThis.verification = { fields, resolve }; });
  globalThis.verification = undefined;
  return [{id:'synthetic-model'}];
};
const service = load('api/service'), original = service.createApiChatService;
service.createApiChatService = (provider, access, ledger) => {
  const instance = original(provider, access, ledger), models = instance.models.bind(instance);
  instance.models = async (...args) => {
    const {key} = await access();
    return key === 'synthetic-api-key' ? verify(key) : models(...args);
  };
  return instance;
};
load('selfHosted/service').verifyServerModels = access => verify(access.token, access.config);
load('speech/remote').verifyRemoteSpeech = access => verify(access.token, { name:access.name, url:access.url, model:access.model });
load('selfHosted/store').SelfHostedServerStore.prototype.save = async () => require('node:crypto').randomUUID();
const owner = () => {
  const windows = BrowserWindow.getAllWindows().filter(win => !win.isDestroyed() &&
    new URL(win.webContents.getURL()).hash === '');
  if (windows.length !== 1) throw Error('Expected one owned synthetic main window');
  return windows[0];
};
// Main intentionally rejects native prompts in a test userData environment.
// Bind this explicit offline input fixture to the real AppKit implementation;
// keep production IPC checks and every credential-helper guard unchanged.
ipc.registerApiConnectionIpc = ports => register({...ports,
  prompt(provider, ...args) {
    return input.promptApiKey(owner(), apiProviders[provider].name, 'zh-CN', ...args);
  },
  promptSpeechKey(provider, ...args) {
    return input.promptApiKey(owner(), speechApiProviders[provider].name, 'zh-CN', ...args);
  },
  promptToken(...args) {
    return input.promptApiKey(owner(), '访问令牌', 'zh-CN', ...args);
  },
  control(command) { input.controlApiKey(owner(), command); },
});
globalThis.secureInputProbe = secureInputProbe;
require(root + '/dist-electron/shared/electron/main.js');
`);
const app = await electron.launch({ args: [entry], env: { ...process.env, VOXCUE_ACCOUNT_API: '', VITE_DEV_SERVER_URL: '' } });
let nativeOutput = '';
app.process().stderr.on('data', chunk => { nativeOutput = (nativeOutput + chunk.toString()).slice(-8000); });
try {
  console.log('[api-key-dialog] account fixture');
  const login = await app.firstWindow();
  login.setDefaultTimeout(15000);
  await installUiAccount(app);
  const page = await enterPrimaryUiAccount(app, login);
  page.setDefaultTimeout(15000);
  await focusUiWindow(app, page);
  await page.getByRole('button', { name: '用户菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: 'AI 服务', exact: true }).click();
  await settings.getByRole('radio', { name: 'API 密钥', exact: true }).click();
  const row = settings.getByRole('group', { name: 'OpenAI API', exact: true });
  const disclosure = row.locator('.api-service-disclosure');
  if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
  let label = 'OpenAI API 密钥';
  const state = () => app.evaluate((_, label) => JSON.parse(globalThis.secureInputProbe('geometry', label)), label);
  const nativeCommand = action => app.evaluate((_, { action, label }) => globalThis.secureInputProbe(action, label), { action, label });
  const window = await app.browserWindow(page);
  const waitFor = async (condition, description) => {
    const end = Date.now() + 5000;
    while (!(await condition())) {
      if (Date.now() >= end) throw Error(description);
      await new Promise(resolve => setTimeout(resolve, 16));
    }
  };
  const focused = locator => locator.evaluate(node => document.activeElement === node);
  const assertGeometry = async (dialog, dark) => {
    const slot = await dialog.locator('[data-api-key-field]').boundingBox();
    const zoom = await window.evaluate(win => win.webContents.getZoomFactor());
    const field = await state();
    assert.notEqual(field.state, 'closed');
    assert.notEqual(field.state, 'hidden');
    assert.equal(field.dark, dark);
    assert.ok(Math.abs(field.x - Math.round(slot.x) * zoom) < 1 / 64, JSON.stringify({ slot, zoom, field }));
    assert.ok(Math.abs(field.width - Math.round(slot.width) * zoom) < 1 / 64, JSON.stringify({ slot, zoom, field }));
    assert.ok(Math.abs(field.y + field.height / 2 - (Math.round(slot.y) + Math.round(slot.height) / 2) * zoom) < 1, JSON.stringify({ slot, zoom, field }));
    assert.equal(field.font, 14 * zoom);
    const foreground = await dialog.locator('.api-key-input-frame').evaluate(node =>
      getComputedStyle(node).color.match(/\d+/g).slice(0, 3).reduce((rgb, n) => rgb * 256 + Number(n), 0));
    assert.equal(field.foreground, foreground);
    assert.equal(field.transparent, true);
    assert.ok(field.backingScale > 0);
    return field;
  };
  for (const dark of [false, true]) {
    console.log('[api-key-dialog] theme', dark ? 'dark' : 'light');
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark);
    await row.getByRole('button', { name: '更换密钥', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '更换 API 密钥', exact: true });
    // Every observed visible native field must follow modal entry; samples stay
    // in memory and use only the owned window, without screen capture.
    await dialog.waitFor();
    const deadline = Date.now() + 5000;
    while (true) {
      const field = await state();
      const entering = await dialog.evaluate(node => node.getAnimations().some(animation =>
        animation instanceof CSSAnimation && animation.animationName === 'modal-fade-in' && animation.playState === 'running'));
      assert.ok(field.state === 'closed' || field.state === 'hidden' || !entering, 'Native editor must not appear during modal entry');
      if (field.state === 'masked' && !entering) break;
      if (Date.now() >= deadline) throw Error('Native editor did not appear after modal entry: ' + JSON.stringify({
        field, entering, error: await dialog.getByRole('alert').allTextContents(),
      }));
    }
    await assertGeometry(dialog, dark);
    await nativeCommand('type');
    await dialog.getByRole('button', { name: '显示密钥', exact: true }).click();
    assert.equal((await assertGeometry(dialog, dark)).state, 'visible');
    assert.equal((await state()).length, 'synthetic-api-key'.length);
    await dialog.getByRole('button', { name: '隐藏密钥', exact: true }).click();
    assert.equal((await assertGeometry(dialog, dark)).state, 'masked');
    for (const zoom of [0.8, 1.2, 1]) {
      await window.evaluate((win, zoom) => win.webContents.setZoomFactor(zoom), zoom);
      await page.waitForFunction(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertGeometry(dialog, dark);
    }
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), !dark);
    await page.waitForFunction(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await assertGeometry(dialog, !dark);
    assert.equal(await page.evaluate(() => document.documentElement.outerHTML.includes('synthetic-api-key')), false);
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await state()).state, 'closed');
    // Cancelling during entry must never recreate an editor after its owner ends.
    await row.getByRole('button', { name: '更换密钥', exact: true }).click();
    await page.getByRole('dialog', { name: '更换 API 密钥', exact: true }).getByRole('button', { name: '取消', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await state()).state, 'closed');
  }
  // Exercise native Enter through the actual configure IPC for all four callers.
  // Hold only provider verification so the locked React form can be observed.
  const category = name => settings.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name, exact: true });
  for (const mode of ['api', 'model', 'speech', 'speech-api']) {
    console.log('[api-key-dialog] submission', mode);
    const server = mode === 'model' || mode === 'speech';
    await category(mode.startsWith('speech') ? '语音服务' : 'AI 服务').click();
    await settings.getByRole('radio', { name: server ? '自建服务器' : 'API 密钥', exact: true }).click();
    if (server) await settings.getByRole('button', { name: '添加', exact: true }).click();
    else {
      if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
      await row.getByRole('button', { name: '更换密钥', exact: true }).click();
    }
    label = server ? '访问令牌 API 密钥' : 'OpenAI API 密钥';
    const title = server ? (mode === 'model' ? '添加自建服务器' : '添加语音服务器') : '更换 API 密钥';
    const dialog = page.getByRole('dialog', { name: title, exact: true });
    const slot = dialog.locator('[data-api-key-field]');
    await waitFor(async () => (await state()).state === 'masked', 'Native editor failed to open for ' + mode);
    const name = dialog.getByLabel('名称', { exact: true });
    const address = dialog.getByLabel('服务地址', { exact: true });
    const model = dialog.getByLabel('模型（可选）', { exact: true });
    const serverName = '合成服务器 ' + mode;
    const url = 'http://127.0.0.1:1/v1';
    if (server) {
      assert.equal(await focused(name), true);
      assert.equal((await state()).focused, false);
      await name.fill(serverName);
      if (mode === 'speech') await dialog.getByRole('radio', { name: '按句上传', exact: true }).click();
      await model.fill('synthetic-model');
      await address.fill(url);
      // A native focus change (without moving DOM focus first) must transfer
      // Chromium's logical focus before the first character is typed.
      await nativeCommand('focus');
    }
    await waitFor(async () => (await state()).focused && await focused(slot), 'Missing request-scoped native focus for ' + mode);
    await nativeCommand('backtab');
    const previous = server ? address : dialog.locator('.dialog-close-button');
    await waitFor(() => focused(previous), 'Shift+Tab did not return to previous control for ' + mode);
    await page.keyboard.press('Tab');
    await waitFor(async () => (await state()).focused, 'Tab did not enter the AppKit field for ' + mode);
    await nativeCommand('tab');
    const reveal = dialog.getByRole('button', { name: server ? '显示令牌' : '显示密钥', exact: true });
    await waitFor(() => focused(reveal), 'Tab did not reach reveal button for ' + mode);
    await page.keyboard.press('Shift+Tab');
    await waitFor(async () => (await state()).focused, 'Shift+Tab did not enter the AppKit field for ' + mode);
    await nativeCommand('type');
    await nativeCommand('enter');
    const saving = dialog.getByRole('button', { name: '正在验证…', exact: true });
    await saving.waitFor();
    assert.equal(await saving.isDisabled(), true);
    assert.equal((await state()).state, 'closed');
    await waitFor(() => app.evaluate(() => !!globalThis.verification), 'Synthetic verification did not start for ' + mode);
    if (server) {
      for (const field of [name, address, model]) assert.equal(await field.isDisabled(), true);
      const fields = await app.evaluate(() => globalThis.verification.fields);
      assert.deepEqual([fields.name, fields.url, fields.model], [serverName, url, 'synthetic-model']);
    }
    await app.evaluate(() => globalThis.verification.resolve());
    await dialog.waitFor({ state: 'hidden' });
  }
  await category('AI 服务').click();
  await settings.getByRole('radio', { name: 'API 密钥', exact: true }).click();
  if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
  await row.getByRole('button', { name: '更换密钥', exact: true }).click();
  await waitFor(async () => (await state()).focused, 'Native editor failed to focus after previous prompt');
  await nativeCommand('escape');
  await page.getByRole('dialog', { name: '更换 API 密钥', exact: true }).waitFor({ state: 'hidden' });
  assert.equal((await state()).state, 'closed');
  await row.getByRole('button', { name: /^移除密钥/ }).click();
  await row.getByRole('button', { name: /^确认/ }).click();
  await row.getByRole('button', { name: '添加密钥', exact: true }).click();
  const add = page.getByRole('dialog', { name: '添加 API 密钥', exact: true });
  await add.getByRole('button', { name: '验证并保存', exact: true }).waitFor({ state: 'visible' });
  await add.getByRole('button', { name: '取消', exact: true }).click();
  await add.waitFor({ state: 'hidden' });
  assert.equal((await state()).state, 'closed');
  const ownerState = () => window.evaluate(win => ({
    window: win.id, contents: win.webContents.id, handle: win.getNativeWindowHandle().toString('hex'), destroyed: win.isDestroyed(),
    listeners: { closed: win.listenerCount('closed'), destroyed: win.webContents.listenerCount('destroyed'),
      gone: win.webContents.listenerCount('render-process-gone'), navigation: win.webContents.listenerCount('did-start-navigation') },
  }));
  const baseline = await ownerState();
  await row.getByRole('button', { name: '添加密钥', exact: true }).click();
  await add.waitFor();
  // Scope the AppKit query to the existing native owner, so losing key-window
  // focus during a renderer crash cannot masquerade as removal of its editor.
  await window.evaluate(async (win, label) => {
    const deadline = Date.now() + 5000;
    while (JSON.parse(globalThis.secureInputProbe('geometry', label, win.getNativeWindowHandle())).state !== 'masked') {
      if (Date.now() >= deadline) throw Error('Real AppKit editor did not open for renderer-crash cleanup');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }, label);
  const pending = await ownerState();
  assert.deepEqual(pending.listeners, Object.fromEntries(Object.entries(baseline.listeners).map(([event, count]) => [event, count + 1])),
    'The pending real prompt owns exactly its native-close and scoped IPC listeners');
  await Promise.all([page.waitForEvent('crash'), window.evaluate(win => win.webContents.forcefullyCrashRenderer())]);
  const retired = await window.evaluate(async (win, { label, baseline }) => {
    const deadline = Date.now() + 5000;
    while (true) {
      if (win.isDestroyed() || win.webContents.isDestroyed()) throw Error('Renderer crash must retain its native owner');
      const listeners = { closed: win.listenerCount('closed'), destroyed: win.webContents.listenerCount('destroyed'),
        gone: win.webContents.listenerCount('render-process-gone'), navigation: win.webContents.listenerCount('did-start-navigation') };
      const field = JSON.parse(globalThis.secureInputProbe('geometry', label, win.getNativeWindowHandle()));
      if (field.state === 'closed' && Object.keys(listeners).every(event => listeners[event] === baseline.listeners[event]))
        return { window: win.id, contents: win.webContents.id, handle: win.getNativeWindowHandle().toString('hex'),
          destroyed: false, listeners, field: field.state };
      if (Date.now() >= deadline) throw Error('Real AppKit crash cleanup did not retire its field/listeners: ' + JSON.stringify({ listeners, field }));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }, { label, baseline });
  assert.deepEqual(retired, { ...baseline, field: 'closed' }, 'The same native owner survives while its actual field and prompt listeners are released');
  console.log('PASS four real dialogs: AppKit initial and bidirectional focus, Enter and locked submission, Escape, geometry/theme, reveal/mask, zoom and renderer-crash cleanup.');
} catch (error) {
  console.error('[api-key-dialog] owned native diagnostics:', nativeOutput);
  for (const page of app.windows()) {
    console.error('[api-key-dialog] owned UI:', await page.evaluate(() => ({
      role: location.hash,
      alerts: [...document.querySelectorAll('[role="alert"]')].map(node => node.textContent),
      login: [...document.querySelectorAll('button')].filter(node => node.type === 'submit' && node.textContent === '登录').map(node => ({ text: node.textContent, disabled: node.disabled })),
    })).catch(() => 'unavailable'));
  }
  throw error;
} finally { await closeUiApp(app); }
