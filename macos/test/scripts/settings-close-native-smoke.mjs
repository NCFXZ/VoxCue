import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { electron, testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { offlineElectronEntry } from '../../../shared/test/scripts/offline-electron-entry.mjs';
import {
  closeUiApp, connectUiAccount, focusUiWindow, installUiAccount,
} from '../../../shared/test/scripts/install-ui-account.mjs';
import { buildAppKitHitProbe, ownedAppKitPoint, ownedAppKitHitTest } from './appkit-hit-test.mjs';

const profile = path.join(testRoot, 'settings-close');
const probe = buildAppKitHitProbe();
const screenshots = process.argv.find(arg => arg.startsWith('--screenshots='))?.slice(14);
if (screenshots) {
  assert.ok(path.isAbsolute(screenshots));
  await mkdir(screenshots, { recursive: true });
}

function captureWindow(number, name) {
  assert.ok(Number.isSafeInteger(number) && number > 0);
  execFileSync('/usr/sbin/screencapture', [
    '-x', '-o', '-l', String(number), path.join(screenshots, name + '.png'),
  ]);
}

async function resize(page, main, width, height) {
  await main.evaluate((win, [width, height]) => win.setSize(width, height), [width, height]);
  await page.waitForFunction(([width, height]) => innerWidth === width && innerHeight === height, [width, height]);
}

async function closePoint(button, edge) {
  return button.evaluate((button, edge) => {
    const box = button.getBoundingClientRect();
    const x = edge === 'left' ? box.left + 4 : edge === 'right' ? box.right - 4 : box.left + box.width / 2;
    const y = box.top + box.height / 2;
    if (!button.contains(document.elementFromPoint(x, y))) throw Error('The close button is covered inside the page');
    window.settingsMouseEvents = [];
    for (const type of ['mousedown', 'mouseup', 'click']) {
      button.addEventListener(type, event => window.settingsMouseEvents.push([event.type, event.isTrusted]), { once: true });
    }
    return { x: x / innerWidth, y: y / innerHeight };
  }, edge);
}

const app = await electron.launch({
  args: [await offlineElectronEntry()],
  env: { ...process.env, COPILOT_TEST_USER_DATA: profile, VITE_DEV_SERVER_URL: '' },
});
try {
  await installUiAccount(app, { components: true });
  const page = await connectUiAccount(app, await app.firstWindow());
  page.setDefaultTimeout(5000);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => localStorage.setItem('voxcue-language-v1', 'en'));
  await page.reload();
  await page.waitForFunction(() =>
    document.documentElement.lang === 'en' && document.documentElement.classList.contains('dark'));
  const main = await app.browserWindow(page);
  const id = await main.evaluate(win => win.id);
  assert.equal(await main.evaluate(win => win.webContents.getZoomFactor()), 1);
  const scale = await page.evaluate(() => devicePixelRatio);
  if (process.env.VOXCUE_TEST_SCALE_FACTOR) assert.equal(scale, Number(process.env.VOXCUE_TEST_SCALE_FACTOR));
  const nativePoint = ownedAppKitPoint(app, id, profile, probe);
  const expectHit = ownedAppKitHitTest(app, id, profile, probe);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const button = settings.getByRole('button', { name: 'Close settings', exact: true });
  const cases = [
    { width: 1280, height: 800, edge: 'center' },
    { width: 960, height: 680, edge: 'center' },
    { width: 960, height: 680, edge: 'left', resizeOpen: true },
    { width: 960, height: 680, edge: 'right' },
  ];
  for (const { width, height, edge, resizeOpen } of cases) {
    await resize(page, main, resizeOpen ? 1280 : width, resizeOpen ? 800 : height);
    await page.locator('.user-button').click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await button.waitFor();
    if (resizeOpen) await resize(page, main, width, height);
    await focusUiWindow(app, page);
    await page.waitForFunction(() => document.getAnimations().every(animation =>
      animation.effect?.getTiming().iterations === Infinity || animation.playState !== 'running'));
    const bounds = await main.evaluate(win => win.getBounds());
    const point = await closePoint(button, edge);
    const hit = await nativePoint(point);
    const capture = screenshots && edge === 'center';
    if (capture) captureWindow(hit.windowNumber, 'settings-' + width);
    console.log('AppKit settings close', JSON.stringify({ scale, width, height, edge, resizeOpen, hit: hit.hitClass }));

    // The parent can end this single owned process even if native window
    // tracking stalls AppKit's main thread during a regression.
    const watchdog = setTimeout(() => app.process().kill('SIGKILL'), 8000);
    try {
      await nativePoint(point, true);
      await page.waitForFunction(() => !document.querySelector('dialog.settings-dialog, [data-modal-exit]'),
        undefined, { timeout: 3000 });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    } finally {
      clearTimeout(watchdog);
    }
    assert.ok(hit.contentReceivesMouse, JSON.stringify(hit));
    assert.deepEqual(await page.evaluate(() => window.settingsMouseEvents), [
      ['mousedown', true], ['mouseup', true], ['click', true],
    ]);
    assert.ok(await main.evaluate(win => !win.isDestroyed() && win.isVisible() && win.isFocused()));
    assert.deepEqual(await main.evaluate(win => win.getBounds()), bounds);
    if (capture && width === 960) captureWindow(hit.windowNumber, 'settings-960-closed');

    const dragPoint = await page.locator('.sidebar-wordmark strong').evaluate(wordmark => {
      const heading = wordmark.closest('.sidebar-heading');
      if (getComputedStyle(heading).webkitAppRegion !== 'drag') throw Error('Sidebar lost its drag region');
      const box = wordmark.getBoundingClientRect();
      return { x: (box.left + box.width / 2) / innerWidth, y: (box.top + box.height / 2) / innerHeight };
    });
    await expectHit(dragPoint, false, 'AppKit should own title dragging again after settings close');
  }
  await main.dispose();
  console.log('PASS native settings close and restored sidebar drag routing at device scale', scale);
} finally {
  await closeUiApp(app);
}
