import { connectUiAccount } from './install-ui-account.mjs';
import { waitForAsync } from './wait-for-async.mjs';
import { testRoot, electron } from './test-workspace.mjs';
import workspace from '../../scripts/workspace.mjs';
import { offlineElectronEntry } from './offline-electron-entry.mjs';
import { installUiAccount, closeUiApp, focusUiWindow } from './install-ui-account.mjs';
import { captureRequested } from './capture-requested.mjs';
import { verifyRoundCapFrames } from './continuous-corners.mjs';
import { assertInitialDownloadProgress, assertDownloadButton, pointAtControl } from './assert-download-button.mjs';
import { assertLoadingIcon } from './assert-loading-icon.mjs';
import { assertFixedUiZoom } from './assert-fixed-ui-zoom.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const profile = path.join(testRoot, 'profile');
for (const name of ['profile', 'tmp', 'home'])
  await mkdir(path.join(testRoot, name), { recursive: true });
const { profileDirectory } = workspace.platformRequire('./dist-electron/shared/electron/accountProfilePaths.js');
const accountProfile = profileDirectory(profile, 'account:a0000000-0000-4000-8000-000000000001');
await mkdir(accountProfile, { recursive: true });
const preference = path.join(accountProfile, 'update-settings.json');
await writeFile(preference, JSON.stringify({ schemaVersion: 1, autoDownload: false }));
const fixture = path.join(testRoot, 'updates-sidebar.cjs');
await writeFile(
  fixture,
  `
const {app,dialog}=require('electron');
const {EventEmitter}=require('node:events');
app.setAppPath(${JSON.stringify(process.cwd())});
app.getVersion=()=>require(${JSON.stringify(path.resolve('package.json'))}).version;
const driver=new EventEmitter();
driver.downloads=0;
driver.checkForUpdates=async force=>{
 if(driver.retryCalls){
  driver.retryCalls.push(force);
  if(driver.retryCalls.length<=2)throw Error('HTTP 503');
  await new Promise(resolve=>{driver.resumeRetry=resolve;});
 }
 driver.emit('update-available',{version:'9.9.9'});
 return null;
};
driver.restoreDownloadedUpdate=async()=>!!driver.retryCalls;
driver.downloadUpdate=signal=>new Promise((resolve,reject)=>{
 driver.downloads++;
 driver.finishDownload=()=>{driver.emit('update-downloaded');resolve();};
 signal.addEventListener('abort',()=>reject(Object.assign(Error('cancelled'),{name:'AbortError'})),{once:true});
});
driver.recheckInstall=async()=>{
 if(driver.failOnce){driver.failOnce=false;driver.retryCalls=[];throw Error('invalid manifest');}
 if(globalThis.holdInstall)await new Promise(resolve=>{driver.finishInstallCheck=resolve;});
};
driver.quitAndInstall=()=>{
 globalThis.finishInstall=()=>{
 require('node:fs').writeFileSync(require('node:path').join(app.getPath('userData'),'installed.json'),JSON.stringify({explicit:true}));
 app.quit();
 };
 if(!globalThis.holdInstall)globalThis.finishInstall();
};
globalThis.updateDriver=driver;
globalThis.updateConfirmation=0;
const show=dialog.showMessageBox.bind(dialog);
dialog.showMessageBox=(...args)=>args.at(-1)?.title==='重启并更新 VoxCue'
 ?Promise.resolve({response:globalThis.updateConfirmation}):show(...args);
require(${JSON.stringify(path.resolve('dist-electron/shared/electron/backend/updates/driver.js'))}).createUpdateDriver=()=>driver;
require(${JSON.stringify(path.resolve('dist-electron/shared/electron/main.js'))});
`,
);
const env = {
  ...process.env,
  COPILOT_TEST_USER_DATA: profile,
  VITE_DEV_SERVER_URL: '',
  CFFIXED_USER_HOME: path.join(testRoot, 'home'),
  TMPDIR: path.join(testRoot, 'tmp'),
};
delete env.ELECTRON_RUN_AS_NODE;
let app;
const launch = async () => {
  app = await electron.launch({ args: [await offlineElectronEntry(fixture)], env });
  const login = await app.firstWindow();
  await installUiAccount(app);
  const page = await connectUiAccount(app, login);
  if (process.env.VOXCUE_TEST_SCALE_FACTOR) await assertFixedUiZoom(app, page);
  page.setDefaultTimeout(20000);
  await page.getByRole('button', { name: '聊天模型', exact: true }).waitFor();
  assert.equal(await page.locator('.sidebar-service-status').count(), 0);
  return page;
};
const phase = (page, expected) =>
  waitForAsync(
    page,
    async (expected) => (await window.desktop.updates({ op: 'status' })).phase === expected,
    expected,
  );
const openUpdates = async (page) => {
  await page.getByRole('button', { name: '用户菜单', exact: true }).click();
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '通用', exact: true })
    .click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings
    .getByRole('navigation', { name: '设置分类' })
    .getByRole('button', { name: '关于与更新', exact: true })
    .click();
  return settings;
};
const closeSettings = async (settings) => {
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await settings.waitFor({ state: 'hidden' });
};
const aligned = async (page) => {
  await page.locator('.sidebar-update').evaluate(async (element) => {
    await new Promise(requestAnimationFrame);
    for (;;) {
      if (getComputedStyle(element).borderTopLeftRadius !== '999px')
        throw new Error('Update action must retain round end caps while shrinking');
      element.getBoundingClientRect();
      const animations = element
        .getAnimations()
        .filter((animation) => animation.playState === 'running');
      if (!animations.length) return;
      await Promise.all(animations.map((animation) => animation.finished.catch(() => {})));
      await new Promise(requestAnimationFrame);
    }
  });
  const geometry = await page.locator('.sidebar-status-row').evaluate((element) => {
    const icon = element.querySelector('.sidebar-update');
    const row = element.getBoundingClientRect(),
      button = icon.getBoundingClientRect();
    return {
      fits: button.right <= row.right + 1,
      left: button.left - row.left,
      width: button.width,
      height: button.height,
      collapsed: !!element.closest('.collapsed'),
      centered: Math.abs(button.x + button.width / 2 - row.x - row.width / 2) < 1,
    };
  });
  assert.ok(
    geometry.fits &&
      (geometry.collapsed ? geometry.centered : geometry.left >= 0 && geometry.left <= 1),
    JSON.stringify(geometry),
  );
  assert.equal(geometry.width, 36);
  assert.equal(geometry.height, 36);
};
const morph = async (button, idleSelector, expandedSelector, trigger, expanded) => {
  await focusUiWindow(app, button.page());
  await button.evaluate(
    (element, selectors) => {
      globalThis.updateMorphFrames = new Promise((resolve) => {
        const frames = [];
        const start = performance.now();
        const events = [];
        globalThis.updateMorphPointerEvents = events;
        const eventTypes = ['pointermove', 'pointerover', 'pointerout', 'blur', 'focus'];
        const record = (event) => {
          events.push({ type: event.type, at: performance.now() - start,
            x: event.clientX, y: event.clientY, trusted: event.isTrusted,
            hitOwned: typeof event.clientX === 'number'
              ? element.contains(document.elementFromPoint(event.clientX, event.clientY)) : undefined,
            hovered: element.matches(':hover'), focused: document.hasFocus() });
          if (events.length > 40) events.shift();
        };
        for (const type of eventTypes) window.addEventListener(type, record, true);
        const sampledTransitions = new Set();
        const slowTransitions = () => {
          for (const animation of element.getAnimations({ subtree: true })) {
            if (!(animation instanceof CSSTransition) || sampledTransitions.has(animation)) continue;
            sampledTransitions.add(animation);
            // Keep the real transitions synchronized while sampling their short overlap.
            animation.pause();
            animation.currentTime = 0;
            animation.playbackRate = 0.25;
            animation.play();
          }
        };
        element.addEventListener('transitionrun', slowTransitions);
        let triggered;
        globalThis.updateMorphTriggered = () => {
          triggered = performance.now();
        };
        const sample = () => {
          const style = getComputedStyle(element);
          frames.push({
            width: element.getBoundingClientRect().width,
            height: element.getBoundingClientRect().height,
            radius: style.borderTopLeftRadius,
            radii: ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map(
              (corner) => style['border' + corner + 'Radius'],
            ),
            border: style.borderTopColor,
            idle: Number(getComputedStyle(element.querySelector(selectors[0])).opacity),
            expanded: Number(getComputedStyle(element.querySelector(selectors[1])).opacity),
            hovered: element.matches(':hover'),
            focused: document.hasFocus(),
            focusVisible: element.matches(':focus-visible'),
            active: document.activeElement === element,
            x: element.getBoundingClientRect().x,
            y: element.getBoundingClientRect().y,
          });
          if (
            performance.now() - start < 3000 &&
            (triggered === undefined ||
              performance.now() - triggered < 450 ||
              element
                .getAnimations({ subtree: true })
                .some(
                  (animation) =>
                    animation.playState === 'running' &&
                    animation.effect.getComputedTiming().iterations !== Infinity,
                ))
          )
            requestAnimationFrame(sample);
          else {
            for (const type of eventTypes) window.removeEventListener(type, record, true);
            element.removeEventListener('transitionrun', slowTransitions);
            resolve(frames);
          }
        };
        sample();
      });
    },
    [idleSelector, expandedSelector],
  );
  await trigger();
  await button.page().evaluate(() => globalThis.updateMorphTriggered());
  const frames = await button.page().evaluate(() => globalThis.updateMorphFrames);
  const reportInput = async () => {
    let native;
    if (process.platform === 'win32') {
      const { probe } = await import(pathToFileURL(path.join(workspace.platformRoot, 'test/scripts/window-probe.mjs')).href);
      const owner = await app.browserWindow(button.page());
      try {
        const target = await owner.evaluate(window => ({
          handle: window.getNativeWindowHandle().readBigUInt64LE().toString(), pid: process.pid,
        }));
        native = { target, foreground: probe('foreground'), cursor: probe('cursor-activity'),
          geometry: probe('geometry', target.handle, target.pid) };
      } finally { await owner.dispose(); }
    }
    console.error(JSON.stringify({ morphInput: expanded,
      scale: process.env.VOXCUE_TEST_SCALE_FACTOR ?? '1', native,
      renderer: await button.evaluate(element => ({
        viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
        rect: element.getBoundingClientRect().toJSON(), hovered: element.matches(':hover'),
        focused: document.hasFocus(), active: document.activeElement === element,
        focusVisible: element.matches(':focus-visible'), events: globalThis.updateMorphPointerEvents,
      })) }));
  };
  if (process.argv.includes('--diagnostics'))
    console.log(
      JSON.stringify({
        morph: expanded,
        scale: process.env.VOXCUE_TEST_SCALE_FACTOR ?? '1',
        samples: frames.length,
        states: frames.filter(
          (frame, index) =>
            !index ||
            ['hovered', 'focused', 'x', 'y'].some((key) => frame[key] !== frames[index - 1][key]),
        ),
        settled: frames.at(-1),
      }),
    );
  try {
    verifyRoundCapFrames(frames);
    assert.ok(frames.every((frame) => frame.radius === '999px'));
    assert.ok(frames.every((frame) => frame.border === 'rgba(0, 0, 0, 0)'));
    assert.ok(
      frames.some(
        (frame) => frame.idle > 0 && frame.idle < 1 && frame.expanded > 0 && frame.expanded < 1,
      ),
      'Icon and full label crossfade together: ' +
        JSON.stringify({
          expanded,
          frames: frames.map(({ width, idle, expanded }) => ({ width, idle, expanded })),
        }),
    );
    const settled =
      'Update morph must settle in its requested state: ' + JSON.stringify({ expanded, frames });
    assert.equal(frames.at(-1).idle, expanded ? 0 : 1, settled);
    assert.equal(frames.at(-1).expanded, expanded ? 1 : 0, settled);
    assert.ok(
      expanded ? frames.at(-1).width > frames[0].width : frames.at(-1).width < frames[0].width,
    );
  } catch (error) {
    await reportInput().catch(diagnostic => console.error('Morph input diagnostic unavailable:', diagnostic.message));
    throw error;
  }
};
// A direct click changes action while the pointer is still on the expanded pill.
// Unlike a hover exit, this must also survive the React state change.
async function clickAndRetract(button, nextLabel) {
  await pointAtControl(app, button);
  const sample = await button.evaluateHandle(async (element, label) => {
    await Promise.all(
      element.getAnimations({ subtree: true })
        .filter(animation => animation.effect?.getTiming().iterations !== Infinity)
        .map(animation => animation.finished.catch(() => {})),
    );
    const frames = [];
    const start = performance.now();
    const done = new Promise(resolve => {
      function read() {
        const { width, height, left } = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        frames.push({
          width, height, left,
          radii: ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft']
            .map(corner => style['border' + corner + 'Radius']),
        });
        if (!element.isConnected || performance.now() - start > 2500) resolve(null);
        else if (element.getAttribute('aria-label') === label && width === 36) resolve(frames);
        else requestAnimationFrame(read);
      }
      read();
    });
    return { done };
  }, nextLabel);
  try {
    // The pointer stays inside the resulting circle, even when the label retracts.
    await button.click({ position: { x: 18, y: 18 } });
    const frames = await sample.evaluate(value => value.done);
    assert.ok(frames, 'The same sidebar button must retract into the next action: ' + nextLabel);
    verifyRoundCapFrames(frames);
    assert.equal(frames.at(-1).width, 36);
    assert.ok(frames.every(f => f.height === 36 && Math.abs(f.left - frames[0].left) < 1));
    assert.ok(frames.some(f => f.width > 37 && f.width < frames[0].width - 1),
      'The sidebar action must shrink through intermediate widths: ' + frames.map(f => f.width));
  } finally {
    await sample.dispose();
  }
}
const collapsedAction = async (page, button) => {
  await page.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector('.sidebar')?.classList.contains('collapsed'),
  );
  await button.hover();
  await aligned(page);
  for (const dark of [false, true]) {
    await page.evaluate((value) => document.documentElement.classList.toggle('dark', value), dark);
    for (const control of await page.locator('.sidebar .nav-item, .sidebar .user-button').all()) {
      await control.hover();
      const box = await control.boundingBox();
      const sidebarBox = await page.locator('.sidebar').boundingBox();
      assert.equal(Math.round(box.width * 64), 44 * 64);
      assert.equal(Math.round(box.height * 64), 44 * 64);
      assert.ok(Math.abs(box.x + box.width / 2 - sidebarBox.x - sidebarBox.width / 2) < 1);
    }
    await page.getByRole('button', { name: '面试记录', exact: true }).hover();
    await captureRequested(page, 'sidebar-square-' + (dark ? 'dark' : 'light'));
  }
  assert.equal(await button.innerText(), '', 'Collapsed sidebar actions have no visible text');
  await page.keyboard.press('Tab');
  await button.focus();
  await aligned(page);
  assert.equal(await button.innerText(), '');
  await page.getByRole('button', { name: '展开侧栏', exact: true }).click();
  await page.mouse.move(800, 100);
  await button.evaluate((node) => node.blur());
};
try {
  let page = await launch();
  const sidebar = page.locator('.sidebar-bottom');
  const reminder = page.getByRole('complementary', { name: '更新提醒', exact: true });
  await phase(page, 'available');
  assert.equal(await app.evaluate(() => globalThis.updateDriver.downloads), 0);
  await sidebar.getByRole('button', { name: '下载更新', exact: true }).waitFor();
  for (const dark of [false, true]) {
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), dark);
    await aligned(page);
    await page.screenshot(); // Buffer only.
    await captureRequested(page, 'download-idle-' + (dark ? 'dark' : 'light'));
  }
  const available = sidebar.getByRole('button', { name: '下载更新', exact: true });
  await morph(
    available,
    '.sidebar-update-idle',
    '.sidebar-update-expanded',
    () => pointAtControl(app, available),
    true,
  );
  await morph(
    available,
    '.sidebar-update-idle',
    '.sidebar-update-expanded',
    () => pointAtControl(app, available, false),
    false,
  );
  await pointAtControl(app, available);
  await available.locator('.sidebar-update-label').waitFor({ state: 'visible' });
  await available.focus();
  await available.evaluate(async (element) => {
    element.getBoundingClientRect();
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {})),
    );
  });
  await captureRequested(page, 'download-expanded', { animations: 'allow' });
  await available.evaluate((element) => element.blur());
  const progress = sidebar.locator('.download-button');
  await clickAndRetract(available, '更新下载中');
  await phase(page, 'downloading');
  await sidebar.getByRole('button', { name: '更新，取消下载', exact: true }).waitFor();
  await pointAtControl(app, progress);
  await progress.locator('.download-button-cancel').waitFor({ state: 'visible' });
  await clickAndRetract(progress, '下载更新');
  await phase(page, 'available');
  await pointAtControl(app, available, false);
  await aligned(page);
  await assertInitialDownloadProgress(progress, async () => {
    await reminder.getByRole('button', { name: '下载更新', exact: true }).click();
    await phase(page, 'downloading');
  }, { app });
  await page.locator('.breadcrumb').hover();
  await app.evaluate(() => globalThis.updateDriver.emit('download-progress', { percent: 37.8 }));
  await progress.locator('[role="progressbar"][aria-valuenow="37.8"]').waitFor();
  await reminder.locator('[role="progressbar"][aria-valuenow="37.8"]').waitFor();
  await aligned(page);
  await progress.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => {}))),
  );
  if (process.argv.includes('--preview'))
    console.log(
      JSON.stringify({
        preview: '侧栏下载：固定图标大小，仅显示进度圆环',
        jpeg: (
          await page
            .locator('.sidebar-status-row')
            .screenshot({ type: 'jpeg', quality: 85, scale: 'device' })
        ).toString('base64'),
      }),
    );
  assert.equal(
    await progress.locator('.download-ring').evaluate((el) => getComputedStyle(el).color),
    await progress.evaluate((el) => getComputedStyle(el).color),
  );
  await assertDownloadButton(page, progress, { app, iconOnly: true, hoverLabel: '取消下载' });
  await aligned(page);
  await morph(
    progress,
    '.download-button-progress',
    '.download-button-cancel',
    () => pointAtControl(app, progress),
    true,
  );
  await morph(
    progress,
    '.download-button-progress',
    '.download-button-cancel',
    () => pointAtControl(app, progress, false),
    false,
  );
  await pointAtControl(app, progress);
  await progress.locator('.download-button-cancel').waitFor({ state: 'visible' });
  await progress.focus();
  await progress.evaluate(async (element) => {
    element.getBoundingClientRect();
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
        .map((animation) => animation.finished.catch(() => {})),
    );
  });
  await captureRequested(page, 'cancel-expanded', { animations: 'allow' });
  const repeated = await progress.evaluate(button => button.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }),
  ));
  assert.equal(repeated, false, 'Holding Enter across the cancellation delay cannot cancel a download');
  await progress.evaluate((element) => element.blur());
  await collapsedAction(page, progress);
  if (process.argv.includes('--preview')) {
    await page.keyboard.press('Tab');
    await progress.focus();
    await progress.locator('.download-button-cancel').waitFor({ state: 'visible' });
    await progress.evaluate((element) =>
      Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => {}))),
    );
    console.log(
      JSON.stringify({
        preview: '侧栏取消：固定图标大小，仅显示红色取消图标',
        jpeg: (
          await page
            .locator('.sidebar-status-row')
            .screenshot({ type: 'jpeg', quality: 85, scale: 'device' })
        ).toString('base64'),
      }),
    );
  }
  await progress.click();
  await phase(page, 'available');
  let settings = await openUpdates(page);
  const toggle = () => settings.getByRole('switch', { name: '自动下载更新' });
  assert.equal(await toggle().getAttribute('aria-checked'), 'false');
  await toggle().click();
  await phase(page, 'downloading');
  assert.equal(await toggle().getAttribute('aria-checked'), 'true');
  assert.equal(JSON.parse(await readFile(preference, 'utf8')).autoDownload, true);
  assert.match(await settings.locator('.download-button-progress').innerText(), /\d+%/);
  if (process.argv.includes('--preview'))
    console.log(
      JSON.stringify({
        preview: '更新设置中的自动下载开关',
        jpeg: (
          await toggle().locator('..').screenshot({ type: 'jpeg', quality: 80, scale: 'css' })
        ).toString('base64'),
      }),
    );
  await app.evaluate(() => globalThis.updateDriver.emit('download-progress', { percent: 72 }));
  await settings.locator('[role="progressbar"][aria-valuenow="72"]').waitFor();
  await closeSettings(settings);
  await sidebar.locator('.sidebar-update').waitFor({ state: 'hidden' });
  await reminder.waitFor({ state: 'hidden' });
  settings = await openUpdates(page);
  await toggle().click();
  assert.equal(JSON.parse(await readFile(preference, 'utf8')).autoDownload, false);
  await phase(page, 'downloading'); // Turning off future downloads keeps an active download.
  await closeSettings(settings);
  await sidebar.locator('.sidebar-update').waitFor({ state: 'hidden' });
  await reminder.waitFor({ state: 'hidden' });
  await app.evaluate(() => globalThis.updateDriver.finishDownload());
  await phase(page, 'downloaded');
  const install = sidebar.getByRole('button', { name: '重启以更新', exact: true });
  await install.waitFor();
  const reminderInstall = reminder.getByRole('button', { name: '重启并更新', exact: true });
  await reminderInstall.waitFor();
  await aligned(page);
  await morph(
    install,
    '.sidebar-update-idle',
    '.sidebar-update-expanded',
    () => pointAtControl(app, install),
    true,
  );
  await morph(
    install,
    '.sidebar-update-idle',
    '.sidebar-update-expanded',
    () => pointAtControl(app, install, false),
    false,
  );
  await pointAtControl(app, install);
  await install.locator('.sidebar-update-label').waitFor({ state: 'visible' });
  await install.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations().map((animation) => animation.finished.catch(() => {})),
    );
  });
  const expanded = await install.boundingBox();
  assert.ok(expanded.width > 36 && expanded.height === 36);
  assert.equal(await install.innerText(), '重启以更新');
  await captureRequested(page, 'restart-expanded');
  await pointAtControl(app, install, false);
  await aligned(page);
  await collapsedAction(page, install);
  await page.keyboard.press('Tab');
  await install.focus();
  await install.locator('.sidebar-update-label').waitFor({ state: 'visible' });
  await page.evaluate(() => window.desktop.updateSessionState(true));
  await install.click();
  await phase(page, 'downloaded');
  assert.equal(page.isClosed(), false, 'Default save confirmation cancels installation');
  await page.evaluate(() => window.desktop.updateSessionState(false));
  const downloads = await app.evaluate(() => {
    globalThis.updateDriver.failOnce = true;
    return globalThis.updateDriver.downloads;
  });
  await reminderInstall.click();
  await phase(page, 'error');
  const failure = '安装前检查更新失败，请重新检查更新。';
  const checkButton = (root) => root.getByRole('button', { name: '检查更新', exact: true });
  await reminder.getByText(failure, { exact: true }).waitFor();
  for (const root of [sidebar, reminder]) {
    await checkButton(root).waitFor();
    assert.equal(await root.getByRole('button', { name: /重启.*更新|下载更新/ }).count(), 0);
  }
  settings = await openUpdates(page);
  await settings.getByText(failure, { exact: true }).waitFor();
  assert.equal(await settings.getByRole('button', { name: /重启并更新|^下载更新$/ }).count(), 0);
  await checkButton(settings).click();
  await phase(page, 'error');
  await checkButton(settings).waitFor();
  await closeSettings(settings);
  await checkButton(sidebar).click();
  await phase(page, 'error');
  await checkButton(reminder).click();
  await phase(page, 'checking');
  for (const root of [sidebar, reminder]) {
    const checking = root.getByRole('button', { name: '检查中…', exact: true });
    await checking.waitFor();
    assert.equal(await checking.isDisabled(), true);
  }
  await app.evaluate(() => globalThis.updateDriver.resumeRetry());
  await phase(page, 'downloaded');
  await install.waitFor();
  await reminderInstall.waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.updateDriver.retryCalls), [true, true, true]);
  assert.equal(await app.evaluate(() => globalThis.updateDriver.downloads), downloads);
  const exited = app.waitForEvent('close');
  await app.evaluate(() => {
    globalThis.holdInstall = true;
  });
  await reminderInstall.click();
  const checkingInstall = sidebar.getByRole('button', { name: '正在检查…', exact: true });
  await checkingInstall.waitFor();
  assert.equal(await checkingInstall.isDisabled(), true);
  assert.equal(await reminder.getByRole('button', { name: '正在检查…', exact: true }).isDisabled(), true);
  await app.evaluate(() => globalThis.updateDriver.finishInstallCheck());
  const preparing = sidebar.getByRole('button', { name: '正在准备更新', exact: true });
  await preparing.waitFor();
  assert.equal(await preparing.isDisabled(), true);
  assert.equal(await reminder.getByRole('button', { name: '准备更新…', exact: true }).isDisabled(), true);
  for (const dark of [false, true]) {
    await page.evaluate((dark) => document.documentElement.classList.toggle('dark', dark), dark);
    await assertLoadingIcon(page, preparing.locator('.update-spinner'));
    await captureRequested(preparing, 'restart-preparing-' + (dark ? 'dark' : 'light'), {
      animations: 'allow',
    });
  }
  await app.evaluate(() => globalThis.finishInstall());
  await exited;
  app = undefined;
  assert.deepEqual(JSON.parse(await readFile(path.join(profile, 'installed.json'), 'utf8')), {
    explicit: true,
  });
  page = await launch();
  await phase(page, 'available');
  assert.equal(await app.evaluate(() => globalThis.updateDriver.downloads), 0);
  settings = await openUpdates(page);
  assert.equal(await toggle().getAttribute('aria-checked'), 'false');
  console.log(
    'PASS: manual update reminder and progress, silent automatic download, ready-to-install reminder, sidebar morphs, 500 ms guard and explicit save-protected install.',
  );
} finally {
  if (app) await closeUiApp(app);
}
