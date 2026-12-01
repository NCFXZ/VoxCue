import assert from 'node:assert/strict';
import path from 'node:path';
import { electron, testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { offlineElectronEntry } from '../../../shared/test/scripts/offline-electron-entry.mjs';
import { closeUiApp, connectUiAccount, focusUiWindow, installUiAccount } from '../../../shared/test/scripts/install-ui-account.mjs';
import { probe, sizeOwnedClient, stableTarget } from './window-probe.mjs';

assert.equal(probe('desktop').interactive, true);
const cursor = probe('cursor');
let lastClick;
const app = await electron.launch({
  args: [await offlineElectronEntry()],
  env: { ...process.env, COPILOT_TEST_USER_DATA: path.join(testRoot, 'settings-close'), VITE_DEV_SERVER_URL: '' },
});
try {
  await installUiAccount(app, { components: true });
  const page = await connectUiAccount(app, await app.firstWindow());
  await page.evaluate(() => localStorage.setItem('voxcue-language-v1', 'en'));
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  const main = await app.browserWindow(page);
  const owner = await main.evaluate(win => ({ handle: win.getNativeWindowHandle().readBigUInt64LE().toString(), pid: process.pid }));
  const scale = await page.evaluate(() => devicePixelRatio);
  if (process.env.VOXCUE_TEST_SCALE_FACTOR) assert.equal(scale, Number(process.env.VOXCUE_TEST_SCALE_FACTOR));
  assert.equal(await main.evaluate(win => win.webContents.getZoomFactor()), 1);

  async function nativeHit(locator, edge, expected) {
    const point = await stableTarget(locator, async box => {
      const client = probe('geometry', owner.handle, owner.pid);
      const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const x = edge === 'left' ? box.x + 4 : edge === 'right' ? box.x + box.width - 4 : box.x + box.width / 2;
      return {
        x: client.clientX + Math.round(x * client.clientWidth / view.width),
        y: client.clientY + Math.round((box.y + box.height / 2) * client.clientHeight / view.height),
      };
    });
    assert.equal(probe('hit', owner.handle, point.x, point.y).expected, true);
    assert.equal(probe('hittest', owner.handle, point.x, point.y).result, expected);
    return point;
  }

  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const close = settings.getByRole('button', { name: 'Close settings', exact: true });
  function checkResizeEdges() {
    const { x, y, width, height } = probe('geometry', owner.handle, owner.pid);
    const left = x + 2, right = x + width - 3, top = y + 2, bottom = y + height - 3;
    const midX = x + Math.floor(width / 2), midY = y + Math.floor(height / 2);
    for (const [px, py, expected] of [
      [left, midY, 10], [right, midY, 11], [midX, top, 12], [midX, bottom, 15],
      [left, top, 13], [right, top, 14], [left, bottom, 16], [right, bottom, 17],
    ]) {
      assert.equal(probe('hittest', owner.handle, px, py).result, expected,
        'WM_NCHITTEST resize border ' + expected);
    }
  }
  for (const [width, height, edge, resizeOpen] of [
    [1280, 800, 'center', false], [960, 680, 'center', false],
    [960, 680, 'left', true], [960, 680, 'right', false],
  ]) {
    await sizeOwnedClient(main, page, resizeOpen ? 1280 : width, resizeOpen ? 800 : height);
    await page.locator('.user-button').click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await close.waitFor();
    if (resizeOpen) await sizeOwnedClient(main, page, width, height);
    await focusUiWindow(app, page);
    const before = await main.evaluate(win => win.getBounds());
    const point = await nativeHit(close, edge, 1); // HTCLIENT
    assert.equal(probe('foreground').handle, owner.handle);
    probe('click', owner.handle, point.x, point.y);
    lastClick = point;
    await page.waitForFunction(() => !document.querySelector('dialog.settings-dialog, [data-modal-exit]'));
    assert.deepEqual(await main.evaluate(win => win.getBounds()), before);
    assert.ok(await main.evaluate(win => win.isVisible() && win.isFocused()));
    await nativeHit(page.locator('.sidebar-wordmark strong'), 'center', 2); // HTCAPTION
    if (edge === 'center') checkResizeEdges();
    console.log('PASS Windows settings close and restored title dragging', { scale, width, height, edge, resizeOpen });
  }
  await main.dispose();
} finally {
  try {
    if (lastClick && probe('desktop').interactive) {
      const current = probe('cursor-activity');
      if (!current.buttonDown && current.x === lastClick.x && current.y === lastClick.y)
        probe('move', cursor.x, cursor.y, 'if-quiet', current.x, current.y, current.inputTick);
    }
  } finally { await closeUiApp(app); }
}
