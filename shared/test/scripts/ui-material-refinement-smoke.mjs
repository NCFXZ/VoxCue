import { evaluateHistory } from './stored-history-fixture.mjs';
import workspace from '../../scripts/workspace.mjs';
import { cornerShapeNames } from './continuous-corners.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { testRoot, electron } from './test-workspace.mjs';
import { offlineElectronEntry } from './offline-electron-entry.mjs';
import { installUiAccount, closeUiApp, connectUiAccount, focusUiWindow, sizeUiWindow } from './install-ui-account.mjs';
import { captureRequested } from './capture-requested.mjs';

// Real renderer and pointer events; synthetic account, speech and content only.
// Ordinary runs save no images; explicit captures use the requested directory.
const app = await electron.launch({
  args: [await offlineElectronEntry()],
  env: {
    ...process.env,
    COPILOT_TEST_USER_DATA: path.join(testRoot, 'refinement'),
    VITE_DEV_SERVER_URL: '',
  },
});
const errors = [];
const settle = (page) =>
  page.waitForFunction(
    () =>
      !document.documentElement.dataset.viewDirection &&
      document
        .getAnimations()
        .every((a) => a.effect?.getTiming().iterations === Infinity || a.playState !== 'running'),
  );
const theme = async (page, dark) => {
  await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), dark);
  await settle(page);
};
const modalStyle = async (dialog, backdrop = 'rgba(0, 0, 0, 0.4)') => {
  const style = await dialog.evaluate((e) => ({
    shadow: getComputedStyle(e).boxShadow,
    backdrop: getComputedStyle(e, '::backdrop').backgroundColor,
    filter: getComputedStyle(e, '::backdrop').backdropFilter,
  }));
  assert.deepEqual(style, { shadow: 'none', backdrop, filter: 'none' });
};
const hoverOnly = async (page, button) => {
  await page.bringToFront();
  await focusUiWindow(app, page);
  await page.waitForFunction(() => !document.hidden && document.hasFocus());
  let nativeOwnerId;
  if (process.platform === 'darwin') {
    const id = await (await app.browserWindow(page)).evaluate((window) => window.id);
    nativeOwnerId = id;
    const native = await app.evaluate(({ app, BrowserWindow }, id) => ({
      active: app.isActive(),
      focused: BrowserWindow.getFocusedWindow()?.id === id,
      visible: BrowserWindow.fromId(id)?.isVisible(),
    }), id);
    assert.deepEqual(native, { active: true, focused: true, visible: true });
  }
  await page.mouse.move(1, 1);
  await button.evaluate((e) => e.blur());
  await settle(page);
  assert.equal(
    await button.evaluate((e) => getComputedStyle(e).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  assert.equal(await button.evaluate((e) => getComputedStyle(e).boxShadow), 'none');
  await button.scrollIntoViewIfNeeded();
  await settle(page);
  const before = await button.boundingBox();
  const pointer = await page.evaluateHandle(() => {
    const events = [], commands = [], start = performance.now();
    const record = (event) => {
      events.push({
        type: event.type,
        at: performance.now() - start,
        trusted: event.isTrusted,
        x: event.clientX,
        y: event.clientY,
        target: event.target?.outerHTML?.slice(0, 160),
      });
      if (events.length > 24) events.shift();
    };
    const types = ['pointermove', 'pointerover', 'pointerout'];
    for (const type of types) window.addEventListener(type, record, true);
    return {
      events,
      commands,
      command: (stage, point) => {
        commands.push({ stage, at: performance.now() - start, ...point });
        if (commands.length > 8) commands.shift();
      },
      stop: () => {
        for (const type of types) window.removeEventListener(type, record, true);
      },
    };
  });
  try {
    await pointer.evaluate((pointer, point) => pointer.command('locator.hover', point),
      { x: before.x + before.width / 2, y: before.y + before.height / 2 });
    await button.hover();
    await settle(page);
    // Auto-scroll and the completed response can move a proposal after hover's
    // first pointer dispatch. Hit its current center after that layout settles.
    const target = await button.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      return { x, y, hitsButton: node.contains(document.elementFromPoint(x, y)) };
    });
    assert.equal(target.hitsButton, true, 'The settled center must hit the hover control');
    await pointer.evaluate((pointer, point) => pointer.command('mouse.move', point),
      { x: target.x - 1, y: target.y, steps: 2 });
    await page.mouse.move(target.x - 1, target.y, { steps: 2 });
    await pointer.evaluate((pointer, point) => pointer.command('mouse.move', point),
      { x: target.x, y: target.y, steps: 2 });
    await page.mouse.move(target.x, target.y, { steps: 2 });
    await page.waitForFunction((node) => node.matches(':hover'), await button.elementHandle());
    await settle(page);
    assert.equal(await button.evaluate((e) => e.matches(':hover')), true);
  } catch (error) {
    const diagnostics = await button
      .evaluate((e) => {
        const box = e.getBoundingClientRect();
        return {
          label: e.getAttribute('aria-label'),
          box: box.toJSON(),
          viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
          visibility: document.visibilityState,
          hovered: [...document.querySelectorAll(':hover')].map(
            (node) => node.tagName + '.' + node.className,
          ),
          hit: document
            .elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
            ?.outerHTML.slice(0, 300),
          focused: document.hasFocus(),
        };
      })
      .catch((error) => ({ error: error.message }));
    const input = await pointer.evaluate(({ events, commands }) => ({ events, commands })).catch(() => ({}));
    const native = process.platform === 'darwin'
      ? await app.evaluate(({ app, BrowserWindow, screen }, id) => {
        const owner = BrowserWindow.fromId(id);
        return { expectedId: id, active: app.isActive(), focusedId: BrowserWindow.getFocusedWindow()?.id,
          cursor: screen.getCursorScreenPoint(), visible: owner?.isVisible(), focused: owner?.isFocused(),
          content: owner?.getContentBounds(), zoom: owner?.webContents.getZoomFactor() };
      }, nativeOwnerId).catch(error => ({ error: error.message })) : undefined;
    console.error(
      'Hover input failure',
      JSON.stringify({ scale: process.env.VOXCUE_TEST_SCALE_FACTOR, ...diagnostics, ...input, native }),
    );
    throw error;
  } finally {
    await pointer.evaluate((pointer) => pointer.stop()).catch(() => {});
    await pointer.dispose();
  }
  assert.notEqual(
    await button.evaluate((e) => getComputedStyle(e).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  assert.deepEqual(await button.boundingBox(), before);
  await page.keyboard.press('Tab');
  await button.focus();
  await page.mouse.move(1, 1);
  await settle(page);
  assert.equal(await button.evaluate((e) => e.matches(':focus-visible')), true);
  assert.notEqual(
    await button.evaluate((e) => getComputedStyle(e).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  assert.deepEqual(await button.boundingBox(), before);
};
const centeredFont = async (scope) => {
  assert.equal(await scope.getByRole('slider', { name: '面试背景透明度', exact: true }).count(), 1);
  assert.equal(await scope.getByRole('slider', { name: '面试字体大小', exact: true }).count(), 1);
  const bounds = await scope.locator('.interview-display-controls').evaluate((e) => {
    const a = e.getBoundingClientRect(),
      b = e.parentElement.getBoundingClientRect();
    return { center: a.x + a.width / 2, parent: b.x + b.width / 2 };
  });
  assert.ok(Math.abs(bounds.center - bounds.parent) < 1, JSON.stringify(bounds));
};
try {
  await installUiAccount(app, { speech: true, components: true });
  await app.evaluate(({ app }) => {
    const require = process
      .getBuiltinModule('module')
      .createRequire(app.getAppPath() + '/package.json');
    const { ChatGPTService } = require(
      app.getAppPath() + '/dist-electron/shared/electron/backend/chat/service.js',
    );
    ChatGPTService.prototype.stream = async (request) => ({
      answerText: '合成控件回归',
      usage: null,
      sources: [],
      ...(request.id.startsWith('history-title-')
        ? {}
        : {
            profileChanges: {
              background: '合成摘要',
              skills: [
                { id: 'synthetic', title: '合成技能', content: '只用于控件验证', sources: [] },
              ],
            },
          }),
    });
  });
  const login = await app.firstWindow();
  const page = await connectUiAccount(app, login);
  if (process.platform === 'win32') await sizeUiWindow(await app.browserWindow(page), page, 1280, 800);
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.evaluate(() => {
    localStorage.setItem('voxcue-frosted-transparency-v2', '0');
    localStorage.setItem('voxcue-frosted-strength-v1', 'off');
    localStorage.setItem('voxcue-interview-background-transparency-v1', '100');
  });
  await page.reload();
  await connectUiAccount(app, page);
  await page
    .getByRole('button', { name: '聊天模型', exact: true })
    .getByText('Test Model', { exact: true })
    .waitFor();
  for (const dark of [false, true]) {
    await theme(page, dark);
    for (const name of ['添加附件', '聊天模型'])
      await hoverOnly(page, page.getByRole('button', { name, exact: true }));
    assert.equal(await page.getByRole('button', { name: '思考强度', exact: true }).count(), 0);
  }
  await page.getByRole('textbox', { name: '聊天消息', exact: true }).fill('合成控件检查');
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await page.locator('.proposal-view').first().waitFor();
  await page.getByRole('button', { name: '停止回复', exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '展开技能清单', exact: true }).click();
  await settle(page);
  for (const dark of [false, true]) {
    await theme(page, dark);
    for (const button of await page.locator('.proposal-view').all()) await hoverOnly(page, button);
  }
  await page.getByRole('button', { name: '用户菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '通用', exact: true })
    .click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  for (const dark of [false, true]) {
    await theme(page, dark);
    await modalStyle(settings);
    await captureRequested(page, 'main-settings-' + (dark ? 'dark' : 'light'));
  }
  assert.equal(
    await settings.getByRole('slider', { name: '毛玻璃透明度', exact: true }).count(),
    0,
  );
  await settings.getByRole('button', { name: '面试设置', exact: true }).click();
  await centeredFont(settings);
  assert.equal(
    await settings
      .locator('.interview-preview-scene')
      .evaluate((e) => e.classList.contains('dark')),
    true,
  );
  await settings.getByRole('slider', { name: '面试字体大小', exact: true }).fill('18');
  await captureRequested(page, 'settings-centered-font');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  await page.getByRole('button', { name: '知识库', exact: true }).click();
  await page.getByRole('button', { name: '创建知识库', exact: true }).first().click();
  const create = page.getByRole('dialog', { name: '创建知识库', exact: true });
  for (const dark of [false, true]) {
    await theme(page, dark);
    await modalStyle(create);
  }
  await create.getByRole('textbox', { name: '知识库名称', exact: true }).fill('合成材质验证');
  await create.getByRole('button', { name: '保存', exact: true }).click();
  await create.waitFor({ state: 'hidden' });
  const library = page.locator('.knowledge-detail-dialog');
  await library.waitFor();
  for (const dark of [false, true]) {
    await theme(page, dark);
    await modalStyle(library);
  }
  await captureRequested(page, 'knowledge-detail-dimmed');
  await library.getByRole('button', { name: '关闭对话框', exact: true }).click();

  await page.getByRole('button', { name: '面试记录', exact: true }).click();
  await evaluateHistory(page, async () => {
    const start = Date.now() - 600000;
    const record = {
      id: 'material-history',
      title: '合成搜索记录',
      titleStatus: 'ready',
      startedAt: start,
      endedAt: Date.now(),
      status: 'ended',
      mock: false,
      transcripts: Array.from({ length: 70 }, (_, i) => ({
        id: 't' + i,
        source: 'system',
        text: '第' + i + '条合成转写，用于检查滚动覆盖。',
        time: '10:00',
        startMs: start + i * 1000,
        final: true,
      })),
      answers: [],
    };
    await fixtureHistory.replace([record]);
  });
  await page.locator('.history-row').waitFor();
  // The page's live controls mount before its view-transition snapshot retires.
  // A coordinate click must target the live surface after that motion settles.
  await page.waitForFunction(() => !document.documentElement.dataset.viewDirection);
  await settle(page);
  const search = page.getByRole('searchbox', { name: '搜索标题' });
  const searchStyle = await search.evaluate((e) => ({
    left: getComputedStyle(e).paddingLeft,
    height: Math.round(e.getBoundingClientRect().height),
  }));
  assert.deepEqual(searchStyle, { left: '20px', height: 36 });
  await search.fill('合成');
  const clear = page.getByRole('button', { name: '清除搜索', exact: true });
  const clearBox = await clear.boundingBox();
  assert.equal(
    await clear.evaluate((button) => {
      const box = button.getBoundingClientRect();
      return button.contains(
        document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
      );
    }),
    true,
    'The center click must hit the live clear-search button',
  );
  await page.mouse.click(clearBox.x + clearBox.width / 2, clearBox.y + clearBox.height / 2);
  assert.equal(await search.inputValue(), '');
  await page
    .locator('.history-row')
    .locator('.history-row-open')
    .click({ position: { x: 16, y: 16 } });
  await page.locator('.record-transcript-scroll').waitFor();
  await settle(page);
  await page.locator('.record-transcript-scroll').evaluate((e) => (e.scrollTop = 320));
  await page.waitForFunction(
    () => Number(document.documentElement.style.getPropertyValue('--web-header-opacity')) === 1,
  );
  await settle(page);
  const header = await page.locator('.record-detail-toolbar').evaluate((e) => ({
    filter: getComputedStyle(e, '::before').backdropFilter,
    opacity: getComputedStyle(e, '::before').opacity,
    width: e.getBoundingClientRect().width,
    parent: e.parentElement.getBoundingClientRect().width,
    height: e.getBoundingClientRect().height,
    materialHeight: parseFloat(getComputedStyle(e, '::before').height),
  }));
  assert.match(header.filter, /blur\(24px\)/);
  assert.equal(header.opacity, '1');
  assert.equal(header.width, header.parent);
  assert.ok(Math.abs(header.height - header.materialHeight) < 1, JSON.stringify(header));
  const clips = await page.locator('.record-transcript-scroll').evaluate(node => {
    const physical = (left, top, right, bottom) => {
      const x = Math.ceil(left * devicePixelRatio), y = Math.ceil(top * devicePixelRatio);
      return {
        left: x, top: y,
        width: Math.floor(Math.min(right, innerWidth) * devicePixelRatio) - x,
        height: Math.floor(Math.min(bottom, innerHeight) * devicePixelRatio) - y,
      };
    };
    const transcript = node.getBoundingClientRect();
    const bar = document.querySelector('.record-detail-toolbar').getBoundingClientRect();
    return {
      body: physical(transcript.left + 4, bar.bottom, transcript.right - 4, bar.bottom + 180),
      header: physical(bar.left, bar.top, bar.right, bar.bottom),
    };
  });
  // Capture the compositor's device pixels once per state. CSS-scale clipped
  // screenshots resample the checkerboard at fractional display factors.
  const sharp = workspace.platformRequire('sharp');
  const capture = () => page.screenshot({ scale: 'device' });
  const equalPixels = async (before, after, clip) => {
    const [a, b] = await Promise.all([before, after].map(frame => sharp(frame).extract(clip).raw().toBuffer()));
    return a.equals(b);
  };
  // Sharp, repeating edges reveal blur or fill below the header without depending
  // on glyph antialiasing when Chromium changes its backdrop compositor layers.
  const pattern = await page.addStyleTag({ content: `
    .record-transcript-scroll {
      background: repeating-conic-gradient(var(--foreground) 0 25%, var(--surface) 0 50%) 0 0 / 8px 8px;
    }
    .record-transcript-scroll .record-reading-column { visibility: hidden; }
  ` });
  const materialOn = await capture();
  const materialOff = await page.addStyleTag({
    content: '.record-detail-toolbar::before { content: none !important; }',
  });
  await settle(page);
  const disabledFrame = await capture();
  assert.equal(await equalPixels(materialOn, disabledFrame, clips.body), true,
    'Header material must not cover or blur transcript pixels below the toolbar');
  assert.equal(await equalPixels(materialOn, disabledFrame, clips.header), false,
    'The same material change must affect the pattern inside the toolbar');
  await materialOff.evaluate((e) => e.remove());
  await pattern.evaluate((e) => e.remove());
  await settle(page);
  const coveredHeader = await capture();
  await page.locator('.record-transcript-scroll').evaluate((e) => (e.style.visibility = 'hidden'));
  await settle(page);
  assert.equal(
    await equalPixels(coveredHeader, await capture(), clips.header),
    false,
    'Scrolled transcript content must actually render behind the frosted header',
  );
  await page.locator('.record-transcript-scroll').evaluate((e) => {
    e.style.visibility = '';
  });
  await captureRequested(page, 'history-detail-scrolled');
  await page.locator('.record-transcript-scroll').evaluate((e) => (e.scrollTop = 0));
  await page.waitForFunction(
    () => Number(document.documentElement.style.getPropertyValue('--web-header-opacity')) === 0,
  );
  await page.getByRole('heading', { name: '合成搜索记录', exact: true }).waitFor();

  await page.getByRole('button', { name: '新对话', exact: true }).click();
  await page.locator('.interview-start-trigger').click();
  const [floating] = await Promise.all([
    app.waitForEvent('window'),
    page.getByRole('button', { name: '确认开始', exact: true }).click(),
  ]);
  floating.setDefaultTimeout(15000);
  floating.on('pageerror', (e) => errors.push(e.message));
  await floating.locator('.transcript-item > p').first().waitFor();
  for (const colorScheme of ['light', 'dark']) {
    await page.evaluate((theme) => {
      localStorage.setItem('copilot-theme', theme);
      window.dispatchEvent(new StorageEvent('storage', { key: 'copilot-theme' }));
    }, colorScheme);
    await floating.emulateMedia({ colorScheme });
    assert.equal(
      await floating.locator('html').evaluate((e) => e.classList.contains('dark')),
      true,
    );
  }
  await floating.getByRole('button', { name: '面试设置', exact: true }).click();
  const dialog = floating.getByRole('dialog', { name: '面试设置', exact: true });
  await modalStyle(dialog, 'rgba(0, 0, 0, 0)');
  await centeredFont(dialog);
  await captureRequested(floating, 'interview-settings-clear');
  await dialog.getByRole('button', { name: '关闭对话框', exact: true }).click();
  const end = floating.getByRole('button', { name: '结束面试', exact: true });
  const beforeEnd = await end.boundingBox();
  await end.click();
  const confirm = floating.getByRole('button', { name: '确认结束面试', exact: true });
  await settle(floating);
  const endStyle = await confirm.evaluate((e) => ({
    shadow: getComputedStyle(e).boxShadow,
    filter: getComputedStyle(e).filter,
    color: getComputedStyle(e).color,
    danger: getComputedStyle(e).getPropertyValue('--danger').trim(),
    height: e.getBoundingClientRect().height,
    overflow: e.scrollWidth > e.clientWidth + 1,
    radius: getComputedStyle(e).borderTopLeftRadius,
    corner: getComputedStyle(e).cornerShape,
    iconOnly: e.classList.contains('button-icon'),
  }));
  assert.equal(endStyle.shadow, 'none');
  assert.equal(endStyle.filter, 'none');
  assert.equal(endStyle.color, 'rgb(255, 133, 139)');
  assert.equal(Math.round(endStyle.height * 100) / 100, Math.round(beforeEnd.height * 100) / 100);
  assert.equal(endStyle.overflow, false);
  assert.equal(endStyle.radius, '999px');
  assert.equal(cornerShapeNames(endStyle.corner), 'round');
  assert.equal(endStyle.iconOnly, false);
  await captureRequested(floating, 'end-confirm-capsule');
  assert.deepEqual(
    await page.evaluate(() => ({
      main: document.documentElement.dataset.frostedTransparency,
      interview: document.documentElement.dataset.interviewTransparency,
      saved: localStorage.getItem('voxcue-frosted-transparency-v2'),
    })),
    {
      main: '100',
      interview: '100',
      saved: '0',
    },
  );
  await Promise.all([floating.waitForEvent('close'), confirm.click()]);
  assert.deepEqual(errors, []);
  console.log(
    'PASS: all ten UI refinements, hover-only controls, dim/no-glow dialogs, search inset/clear, platform transparency presets, centered font, dark interview, end confirmation and frosted record header; synthetic data only.',
  );
} finally {
  await app
    .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((win) => win.destroy()))
    .catch(() => {});
  await closeUiApp(app);
}
