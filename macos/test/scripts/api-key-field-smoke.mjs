import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import workspace from '../../../shared/scripts/workspace.mjs';
import { testRoot, electron } from '../../../shared/test/scripts/test-workspace.mjs';
import { closeUiApp, focusUiWindow } from '../../../shared/test/scripts/install-ui-account.mjs';
import { requireUnlockedDesktop } from './desktop-session.mjs';
import { buildSecureInputFixture } from './secure-input-fixture.mjs';

requireUnlockedDesktop();
const fixture = path.join(testRoot, 'secure-input.cjs');
await writeFile(fixture, `
const { app, BrowserWindow } = require('electron');
app.setAppPath(${JSON.stringify(workspace.platformRoot)});
${buildSecureInputFixture()}
const { promptApiKey, controlApiKey } = input;
const field = { x: 40, y: 80, width: 160, height: 24, dark: false };
app.whenReady().then(async () => {
  const win = new BrowserWindow({ webPreferences: { sandbox:true, contextIsolation:true, nodeIntegration:false } });
  await win.loadURL('data:text/html,<title>Owned synthetic input</title><button>Tab target</button>');
  globalThis.input = {
    probe: secureInputProbe,
    checkOrientation(flipped) {
      const label = 'Synthetic API key';
      const handle = secureInputProbe(flipped ? 'flipped-owner' : 'unflipped-owner', label, win.getNativeWindowHandle());
      const binding = input.nativeInput();
      try {
        binding.begin(handle, label, () => {});
        const layout = (...bounds) => binding.layout(...bounds, 14, false, -1);
        for (const bad of [
          [-1, 0, 160, 24, 0, 0, 160, 24], [0, -1, 160, 24, 0, 0, 160, 24],
          [0, 0, 160, 24, 10, 0, 9, 24], [0, 0, 160, 24, 0, 0, 160, 25],
          [0, 0, 0, 24, 0, 0, 0, 24], [NaN, 0, 160, 24, 0, 0, 160, 24],
        ]) require('node:assert/strict').throws(() => layout(...bad), /Native secure input unavailable/);
        layout(-20, -5, 160, 24, 20, 5, 154, 23);
        const field = JSON.parse(secureInputProbe('geometry', label, handle));
        return { state: field.state, x: field.x, midY: field.y + field.height / 2, clip: field.clip };
      } finally {
        binding.command('close');
        secureInputProbe('retire-owner', label, handle);
      }
    },
    open() {
      this.controller = new AbortController();
      this.tab = undefined;
      this.result = promptApiKey(win, 'Synthetic', 'en', this.controller.signal, field, back => { this.tab = back; });
      this.result.catch(() => {});
    },
    control(command) { controlApiKey(win, command); },
    layout(dark) { this.control({action:'layout', field:{...field, x: 52, dark}}); }
  };
});
`);
const app = await electron.launch({ args: [fixture], env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } });
try {
  const page = await app.firstWindow();
  await focusUiWindow(app, page);
  const observed = await app.evaluate(async () => {
    const end = Date.now() + 3000;
    while (!globalThis.input && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    const input = globalThis.input;
    const orientations = [false, true].map(flipped => input.checkOrientation(flipped));
    input.open();
    const mask = input.probe('type');
    input.control({ action: 'layout', field: { x: -20, y: -5, width: 160, height: 24,
      clip: { left: 20, top: 5, right: 154, bottom: 23 }, dark: false } });
    const cropped = JSON.parse(input.probe('geometry'));
    input.control({ action: 'layout', field: { x: 0, y: 0, width: 160, height: 24,
      clip: { left: 0, top: 0, right: 0, bottom: 0 }, dark: false } });
    const hidden = JSON.parse(input.probe('geometry'));
    input.layout(true);
    input.control({ action: 'focus' });
    input.control({ action: 'visibility', visible: true });
    const shown = input.probe('inspect');
    input.control({ action: 'visibility', visible: false });
    const masked = input.probe('tab');
    while (input.tab === undefined && Date.now() < end) await new Promise(r => setTimeout(r, 10));
    const tab = input.tab;
    input.control({ action: 'focus' });
    input.probe('enter');
    const submitted = await input.result;
    const closed = input.probe('inspect');
    input.open();
    input.controller.abort();
    const cancelled = await input.result.then(() => false, error => error.name === 'AbortError');
    return { orientations, mask, shown, masked, tab, correct: submitted === 'synthetic-api-key', closed, cancelled,
      cropped: { state: cropped.state, x: cropped.x, width: cropped.width, clip: cropped.clip },
      hidden: { state: hidden.state, length: hidden.length, focused: hidden.focused } };
  });
  const { orientations, ...actions } = observed;
  for (const geometry of orientations) {
    assert.ok(Math.abs(geometry.midY - 7) < 1);
    assert.deepEqual(geometry.clip, { x: 0, y: 0, width: 134, height: 18 });
    assert.equal(geometry.state, 'masked');
    assert.equal(geometry.x, -20);
  }
  assert.deepEqual(actions, { mask: 'masked', shown: 'visible', masked: 'masked', tab: false,
    correct: true, closed: 'closed', cancelled: true,
    cropped: { state: 'masked', x: -20, width: 160, clip: { x: 0, y: 0, width: 134, height: 18 } },
    hidden: { state: 'hidden', length: 'synthetic-api-key'.length, focused: false } });
  assert.equal(await page.evaluate(() => document.documentElement.outerHTML.includes('synthetic-api-key')), false);
  console.log('PASS AppKit secure field masking, reveal, focus, Tab, Enter, cancellation and renderer isolation.');
} finally { await closeUiApp(app); }
