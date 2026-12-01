import { testRoot, electron } from '../../../shared/test/scripts/test-workspace.mjs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  connectUiAccount,
  focusUiWindow,
  installUiAccount,
} from '../../../shared/test/scripts/install-ui-account.mjs';
import { captureRequested } from '../../../shared/test/scripts/capture-requested.mjs';
import { waitForAsync } from '../../../shared/test/scripts/wait-for-async.mjs';
import { materialProbe } from './window-material-probe.mjs';

async function checkMainWindowCursors(app, page, win) {
  await win.evaluate(window => {
    window.webContents.on('cursor-changed', (_event, type) => { globalThis.observedCursor = type; });
    globalThis.cursorProbeEvents = [];
    window.webContents.on('before-mouse-event', (_event, m) => {
      globalThis.cursorProbeEvents.push([m.type, m.x, m.y, window.isFullScreen(), window.isResizable()]);
      if (globalThis.cursorProbeEvents.length > 6) globalThis.cursorProbeEvents.shift();
    });
  });
  const hover = async (x, y, css, chromium = css) => {
    await page.mouse.move(x, y);
    try {
      await page.waitForFunction(({ x, y, css }) => {
        const hit = document.elementFromPoint(x, y);
        return hit && getComputedStyle(hit).cursor === css;
      }, { x, y, css }, { timeout: 5000 });
      await waitForAsync(app, (_, wanted) => globalThis.observedCursor === wanted, chromium, { timeout: 5000 });
    } catch (cause) {
      const hit = await page.evaluate(([x, y]) => {
        const node = document.elementFromPoint(x, y);
        return node && [node.tagName, node.getAttribute('class'), getComputedStyle(node).cursor];
      }, [x, y]);
      const observed = await app.evaluate(() => [globalThis.observedCursor, globalThis.cursorProbeEvents]);
      throw Error(`Expected ${css}/${chromium} at (${x},${y}); hit=${JSON.stringify(hit)}, events=${JSON.stringify(observed)}`, { cause });
    }
  };
  const { width, height } = await win.evaluate(window => window.getContentBounds());
  const edges = [
    [1, 1, 'nwse-resize'], [width / 2, 1, 'ns-resize'], [width - 2, 1, 'nesw-resize'],
    [width - 2, height / 2, 'ew-resize'], [width - 2, height - 2, 'nwse-resize'],
    [width / 2, height - 2, 'ns-resize'], [1, height - 2, 'nesw-resize'], [1, height / 2, 'ew-resize'],
  ];
  for (const [x, y, cursor] of edges) await hover(x, y, cursor);

  const toggle = page.locator('.sidebar-toggle-button');
  assert.equal(await toggle.evaluate(node => getComputedStyle(node).webkitAppRegion), 'no-drag');
  const center = async locator => {
    const box = await locator.boundingBox();
    return [Math.floor(box.x + box.width / 2), Math.floor(box.y + box.height / 2)];
  };
  await hover(...await center(toggle), 'default', 'pointer');
  const input = page.getByRole('textbox', { name: '聊天消息', exact: true });
  await hover(...await center(input), 'text');

  // Use the flowing answer and scrollbar that share the main window's perimeter.
  await app.evaluate(({ app }) => {
    const require = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
    const { ChatGPTService } = require(app.getAppPath() + '/dist-electron/shared/electron/backend/chat/service.js');
    ChatGPTService.prototype.stream = async (request, emit) => {
      const answerText = 'Synthetic paragraph.\n\n'.repeat(40) + '[Cursor link](https://example.test/reference)';
      emit({ id: request.id, type: 'delta', text: answerText });
      return { answerText, sources: [], usage: null };
    };
  });
  await input.fill('Synthetic cursor check');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  const link = page.getByRole('link', { name: 'Cursor link', exact: true });
  await link.scrollIntoViewIfNeeded({ timeout: 5000 });
  await hover(...await center(link), 'pointer', 'hand');
  const scroll = page.locator('.chat-scroll');
  const track = await scroll.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return { x: Math.floor(bounds.right - 5), y: Math.floor(bounds.top + bounds.height / 2), before: node.scrollTop };
  });
  assert.ok(track.before > 0, 'The chat scroll track must have content above it');
  await hover(track.x, track.y, 'default', 'pointer');
  await page.mouse.wheel(0, -150);
  await page.waitForFunction(before => document.querySelector('.chat-scroll').scrollTop < before, track.before, { timeout: 5000 });

  await focusUiWindow(app, page);
  const fullscreen = enabled => win.evaluate((window, enabled) => new Promise((resolve, reject) => {
    const event = enabled ? 'enter-full-screen' : 'leave-full-screen';
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      window.removeListener(event, done);
      reject(Error(`Expected ${event}; native state=${window.isFullScreen()}, visible=${window.isVisible()}, focused=${window.isFocused()}, fullScreenable=${window.isFullScreenable()}`));
    }, 7000);
    window.once(event, done);
    window.setFullScreen(enabled);
  }), enabled);
  await hover(1, height / 2, 'ew-resize');
  await fullscreen(true);
  try {
    const full = await win.evaluate(window => window.getContentBounds());
    await hover(1, Math.floor(full.height / 2), 'default', 'pointer');
  } finally {
    await fullscreen(false);
  }
  await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height,
    { width, height }, { timeout: 5000 });
  await focusUiWindow(app, page);
  await page.mouse.move(width / 2, height / 2);
  try {
    await hover(1, height / 2, 'ew-resize');
  } catch (error) {
    // AppKit can replay the physical pointer position after the window has
    // left fullscreen. Only re-enter the edge if another move displaced it.
    const displaced = await app.evaluate((_, y) => {
      const moves = globalThis.cursorProbeEvents.filter(([type]) => type === 'mouseMove');
      const last = moves.at(-1);
      return moves.some(([, x, atY]) => x === 1 && atY === y) &&
        last && (last[1] !== 1 || last[2] !== y);
    }, height / 2);
    if (!displaced) throw error;
    await hover(1, height / 2, 'ew-resize');
  }
}

await mkdir(path.join(testRoot, 'test/results'), { recursive: true });
const output = await mkdtemp(path.resolve(path.join(testRoot, 'test/results/window-native-')));
const env = { ...process.env, COPILOT_TEST_USER_DATA: output, VITE_DEV_SERVER_URL: '' };
delete env.ELECTRON_RUN_AS_NODE;
const app = await electron.launch({ args: ['.'], env });
const testProcess = app.process();
const checks = [],
  errors = [];
try {
  const login = await app.firstWindow();
  await login.getByRole('heading', { name: '登录 VoxCue', exact: true }).waitFor();
  assert.deepEqual(
    await login.locator('.login-drag-region').evaluate((node) => ({
      display: getComputedStyle(node).display,
      width: node.getBoundingClientRect().width,
      height: node.getBoundingClientRect().height,
      top: node.getBoundingClientRect().top,
      viewport: innerWidth,
      region: getComputedStyle(node).webkitAppRegion,
      hidden: node.getAttribute('aria-hidden'),
      tabIndex: node.tabIndex,
    })),
    {
      display: 'block',
      width: await login.evaluate(() => innerWidth),
      height: 72,
      top: 0,
      viewport: await login.evaluate(() => innerWidth),
      region: 'drag',
      hidden: 'true',
      tabIndex: -1,
    },
    'Mac login uses only the full-width top drag strip without a focus or accessibility item',
  );
  assert.equal(await login.locator('.window-controls').count(), 0);
  assert.deepEqual(
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].getWindowButtonPosition(),
    ),
    { x: 16, y: 18 },
  );
  await login.screenshot({});
  await captureRequested(login, 'mac-login-native-chrome');
  checks.push('登录窗口使用系统左上角控件，HTML 中没有 Windows 窗口按钮');
  await installUiAccount(app);
  const page = await connectUiAccount(app, login);
  page.on('pageerror', (error) => errors.push(error.message));
  const surface = page;
  const input = () => surface.getByRole('textbox', { name: '聊天消息', exact: true });
  await input().waitFor();
  await surface.waitForFunction(() => !document.querySelector('[aria-label="聊天消息"]').disabled);
  const main = await app.browserWindow(page);
  const mainWindowId = await main.evaluate((win) => win.id);
  const material = await app.evaluate(
    ({ app, BrowserWindow }, { probePath, mainWindowId }) => {
      if (!app.getPath('userData').includes('/test/results/window-native-'))
        throw Error('Non-test profile');
      const require = process
        .getBuiltinModule('module')
        .createRequire(app.getAppPath() + '/package.json');
      const win = BrowserWindow.fromId(mainWindowId);
      return require(probePath).probe(win.getNativeWindowHandle());
    },
    { probePath: materialProbe, mainWindowId },
  );
  assert.ok(material.sidebars > 0 && material.visible > 0, JSON.stringify(material));
  assert.equal(material.cursorViews, 0, 'The native frame has no intermediary VoxCue view');
  assert.ok(material.frameOwnsTitle, 'The native frame itself receives the title-edge hit');
  assert.equal(material.trafficLights, 3, 'All three native window buttons receive hit tests');
  assert.equal(
    await page.locator('body').evaluate((node) => getComputedStyle(node).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  checks.push('真实原生窗口包含可见的旧版sidebar vibrancy，网页无不透明底板遮挡');
  assert.equal(await page.locator('.window-controls').count(), 0);
  assert.equal(await page.locator('.titlebar').count(), 0);
  const metrics = await page.locator('.app-body').evaluate((element) => ({
    top: element.getBoundingClientRect().top,
    height: element.getBoundingClientRect().height,
    viewportHeight: innerHeight,
    brandTop: element.querySelector('.sidebar-wordmark').getBoundingClientRect().top,
    brandHeight: element.querySelector('.sidebar-wordmark').getBoundingClientRect().height,
    headingTop: element.querySelector('.sidebar-heading').getBoundingClientRect().top,
    collapseCenter: (() => {
      const box = element.querySelector('.sidebar-heading button').getBoundingClientRect();
      return box.top + box.height / 2;
    })(),
  }));
  assert.equal(metrics.top, 0);
  assert.equal(metrics.height, metrics.viewportHeight);
  assert.equal(metrics.headingTop, 44);
  assert.equal(metrics.collapseCenter, 25);
  assert.ok(metrics.brandTop >= 44);
  assert.deepEqual(
    await app.evaluate(
      ({ BrowserWindow }, id) => BrowserWindow.fromId(id).getWindowButtonPosition(),
      mainWindowId,
    ),
    { x: 16, y: 18 },
  );
  assert.ok(
    await app.evaluate(({ Menu }) =>
      Menu.getApplicationMenu().items.some((item) => item.role === 'windowmenu'),
    ),
  );
  await page.screenshot({ animations: 'disabled' });
  await captureRequested(page, 'mac-main-native-chrome-light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await page.screenshot({ animations: 'disabled' });
  await captureRequested(page, 'mac-main-native-chrome-dark');
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await page.waitForFunction(() => {
    const sidebar = document.querySelector('.sidebar');
    const toggle = sidebar.querySelector('.sidebar-toggle-button').getBoundingClientRect();
    return sidebar.classList.contains('collapsed') && Math.abs(toggle.top - 54) < 1;
  });
  assert.equal(await page.locator('.window-controls').count(), 0);
  await captureRequested(page, 'mac-main-native-chrome-collapsed');
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await checkMainWindowCursors(app, page, main);
  checks.push('主窗四边四角显示正确的缩放光标，文字、链接、滚动条与原生全屏恢复各自的光标');
  assert.equal(await main.evaluate((win) => win.isFullScreenable()), true);
  await main.evaluate(
    (win) =>
      new Promise((resolve) => {
        win.once('minimize', () => resolve());
        win.minimize();
      }),
  );
  assert.equal(await main.evaluate((win) => win.isMinimized()), true);
  await main.evaluate(
    (win) =>
      new Promise((resolve) => {
        win.once('restore', () => resolve());
        win.restore();
      }),
  );
  await page.waitForFunction(() => document.visibilityState === 'visible');
  checks.push('原生最小化/恢复可用，侧栏收起不遮挡红绿灯，主窗保留系统全屏能力');
  checks.push('主窗口内容从顶部铺满，品牌紧接原生红绿灯下方，菜单和浅深主题正常');
  // Cancel Cmd+Q while an unsaved operation exists. A later red-button close
  // must still leave the Mac app resident rather than replaying the canceled quit.
  await page.evaluate(() => window.desktop.updateSessionState(true));
  await app.evaluate(({ app, dialog }) => {
    if (!app.getPath('userData').includes('/test/results/window-native-'))
      throw Error('Non-test profile');
    dialog.showMessageBox = async () => {
      globalThis.nativeQuitCancelled = true;
      return { response: 0, checkboxChecked: false };
    };
    app.quit();
  });
  await page.waitForFunction(() => document.visibilityState === 'visible');
  assert.equal(await app.evaluate(() => globalThis.nativeQuitCancelled), true);
  await page.evaluate(() => window.desktop.updateSessionState(false));
  await input().fill('Mac 窗口恢复测试草稿');
  const closed = page.waitForEvent('close');
  await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id).close(), mainWindowId);
  await closed;
  assert.equal(testProcess.exitCode, null);
  assert.equal(app.windows().length, 0);
  checks.push('取消退出保持窗口；随后关闭主窗口会保存并驻留 Dock');
  const next = app.waitForEvent('window');
  await app.evaluate(({ app }) => app.emit('activate'));
  const reopened = await next;
  const restored = reopened;
  await restored.getByRole('textbox', { name: '聊天消息', exact: true }).waitFor();
  await restored.waitForFunction(
    () => document.querySelector('[aria-label="聊天消息"]')?.value === 'Mac 窗口恢复测试草稿',
  );
  assert.equal(
    await restored.getByRole('textbox', { name: '聊天消息', exact: true }).inputValue(),
    'Mac 窗口恢复测试草稿',
  );
  checks.push('Dock 激活恢复已登录主窗口和本机草稿');
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Cmd+Q did not quit after save')), 20000);
    testProcess.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  await app.evaluate(({ app }) => app.quit()).catch(() => {});
  assert.equal(await exited, 0);
  checks.push('退出操作完成保存后真正结束进程');
  assert.deepEqual(errors, []);
  await console.log(JSON.stringify({ status: 'passed', checks, errors }, null, 2));
  console.log(JSON.stringify({ status: 'passed', output, checks }));
} catch (error) {
  await console.log(
    JSON.stringify({ status: 'failed', error: String(error), checks, errors }, null, 2),
  );
  throw error;
} finally {
  if (testProcess.exitCode === null) testProcess.kill();
}
