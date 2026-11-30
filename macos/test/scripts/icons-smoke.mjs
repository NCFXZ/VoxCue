import assert from 'node:assert/strict';
import path from 'node:path';
import { assertUiIcon } from '../../../shared/test/scripts/assert-ui-icon.mjs';
import { offlineElectronEntry } from '../../../shared/test/scripts/offline-electron-entry.mjs';
import { testRoot, electron } from '../../../shared/test/scripts/test-workspace.mjs';
import { installUiAccount, connectUiAccount, closeUiApp } from '../../../shared/test/scripts/install-ui-account.mjs';

const app = await electron.launch({
  args: [await offlineElectronEntry()],
  env: { ...process.env, COPILOT_TEST_USER_DATA: path.join(testRoot, 'icon-profile'), VITE_DEV_SERVER_URL: '' },
});
const errors = [];
async function verifyIcons(page, minimum) {
  const icons = await page.locator('svg[data-ui-icon]').evaluateAll(elements =>
    elements.filter(svg => svg.checkVisibility({ opacityProperty: true, visibilityProperty: true })).map(svg => {
      const style = getComputedStyle(svg);
      const ink = svg.getBBox();
      return {
        drawn: ink.width > 0 && ink.height > 0 && [...svg.querySelectorAll('path')].some(path => {
          const paint = getComputedStyle(path);
          return paint.fill === style.color || paint.stroke === style.color;
        }),
        size: svg.style.getPropertyValue('--icon-size'), width: style.width, height: style.height,
      };
    }));
  assert.ok(icons.length >= minimum, JSON.stringify(icons));
  for (const icon of icons) {
    assert.ok(icon.drawn, JSON.stringify(icon));
    assert.equal(icon.width, icon.size);
    assert.equal(icon.height, icon.size);
  }
}
async function verifyRecordingWave(svg) {
  assert.deepEqual(await svg.evaluate(element => {
    const style = getComputedStyle(element);
    return [style.width, style.height, element.querySelectorAll('path').length];
  }), ['18px', '18px', 1]);
}
try {
  const login = await app.firstWindow();
  await login.emulateMedia({ colorScheme: 'light' });
  await login.getByRole('heading', { name: '登录 VoxCue', exact: true }).waitFor();
  await verifyIcons(login, 4);
  await verifyRecordingWave(login.locator('.login-interview-preview .floating-toolbar svg.recording-wave'));

  await installUiAccount(app, { speech: true, components: true });
  const page = await connectUiAccount(app, login);
  page.on('pageerror', error => errors.push(error.message));
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByRole('textbox', { name: '聊天消息', exact: true }).waitFor();
  await verifyIcons(page, 10);
  await assertUiIcon(page.getByRole('button', { name: '新对话', exact: true }), 'Compose24Regular', 18);
  await assertUiIcon(page.getByRole('button', { name: '个人信息', exact: true }), 'Person24Regular', 16);
  await page.getByRole('button', { name: '用户菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  const about = settings.getByRole('button', { name: '关于与更新', exact: true });
  await assertUiIcon(about, 'Info24Regular', 18);
  await settings.getByRole('button', { name: 'AI 服务', exact: true }).click();
  const signIn = settings.getByRole('button', { name: '登录', exact: true });
  const color = () => signIn.locator('svg').evaluate(svg => getComputedStyle(svg).color);
  await assertUiIcon(signIn, 'LogIn', 16);
  await assertUiIcon(settings.getByRole('button', { name: '退出登录', exact: true }), 'LogOut', 16);
  await verifyIcons(settings, 10);
  const light = await color();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await page.waitForFunction(({ svg, light }) => getComputedStyle(svg).color !== light,
    { svg: await signIn.locator('svg').elementHandle(), light });
  await verifyIcons(settings, 10);
  await settings.getByRole('radio', { name: '自建服务器', exact: true }).click();
  await assertUiIcon(settings.locator('.ai-service-label').filter({ hasText: '添加服务器' }), 'ServerLink24Regular', 24);
  await about.click();
  await assertUiIcon(settings.getByRole('button', { name: '检查更新', exact: true }), 'ArrowSync24Regular', 16);
  await settings.getByRole('button', { name: '面试设置', exact: true }).click();
  await settings.getByRole('slider', { name: '面试字体大小', exact: true }).waitFor();
  await verifyRecordingWave(settings.locator('.interview-preview-tools svg.recording-wave'));
  assert.equal(await settings.locator('.display-slider-icon').count(), 4);
  const fills = await settings.locator('.display-opacity-icon').evaluateAll(elements =>
    elements.map(element => getComputedStyle(element, '::after').backgroundColor));
  assert.equal(fills.length, 2);
  assert.notEqual(fills[0], fills[1]);
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  await page.getByRole('button', { name: '开始面试', exact: true }).click();
  const start = page.getByRole('dialog', { name: '开始面试', exact: true });
  const opened = app.waitForEvent('window');
  await start.getByRole('button', { name: '确认开始', exact: true }).click();
  const floating = await opened;
  floating.on('pageerror', error => errors.push(error.message));
  await floating.getByRole('textbox', { name: '面试提问', exact: true }).waitFor();
  await assertUiIcon(floating.getByRole('button', { name: '面试设置', exact: true }), 'Settings24Regular', 16);
  await verifyRecordingWave(floating.locator('.floating-toolbar button.floating-record > svg.recording-wave'));
  assert.equal(await floating.locator('.resize-right svg').evaluate(svg => getComputedStyle(svg).transform),
    'matrix(-1, 0, 0, 1, 0, 0)');
  for (const colorScheme of ['light', 'dark']) {
    await floating.emulateMedia({ colorScheme });
    assert.equal(await floating.locator('html').evaluate(node => node.classList.contains('dark')), true,
      'Interview artwork keeps its fixed dark theme under both system appearances');
    await verifyIcons(floating, 10);
  }
  const closed = floating.waitForEvent('close');
  await floating.evaluate(() => window.desktop.confirmInterviewEnd());
  await closed;
  assert.deepEqual(errors, []);
  console.log('PASS: shared icons match in login, light/dark settings, and the fixed dark interview under both system appearances.');
} finally {
  await closeUiApp(app);
}
