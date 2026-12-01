import assert from 'node:assert/strict';

// Measure fine stripes through the actual menu, then disable its filter to verify
// that the same pixels would otherwise show the background sharply.
export async function assertMenuBackdrop(app, page, backdrop) {
  const menu = page.getByRole('menu');
  await page.waitForFunction(() => {
    const el = document.querySelector('[role="menu"][data-state="open"]');
    return el && !el.hasAttribute('data-menu-height-motion') && el.clientHeight > 0;
  });
  const clip = await menu.evaluate((el, backdrop) => {
    const rect = el.getBoundingClientRect();
    if (backdrop === 'settings') {
      const dialog = el.closest('dialog').getBoundingClientRect();
      if (rect.bottom <= dialog.bottom + 8) throw Error('Expected the source menu to extend past the dialog');
      return {
        x: Math.floor(rect.left + rect.width / 2 - 28),
        y: Math.floor((dialog.bottom + rect.bottom) / 2),
        width: 56, height: 1,
      };
    }
    const sidebar = document.querySelector('.sidebar').getBoundingClientRect();
    const left = Math.ceil(Math.max(rect.left, sidebar.left)) + 8;
    const right = Math.floor(Math.min(rect.right, sidebar.right)) - 8;
    const width = Math.min(56, right - left);
    return {
      // Sample the material inside both surfaces, away from their edge falloff.
      x: left + Math.floor((right - left - width) / 2),
      y: Math.floor(rect.top + rect.height / 2), width, height: 1,
    };
  }, backdrop);
  assert.ok(clip.width >= 18, 'The sample must cover several stripes beneath the menu');
  const target = backdrop === 'sidebar' ? '.sidebar' : '.settings-dialog::after';
  const probe = await page.addStyleTag({ content: `
    .dropdown-content > .dropdown-scroll { visibility: hidden !important; }
    .settings-dialog::after { content: ''; position: absolute; inset: 0; z-index: 2; pointer-events: none; }
    ${target} { background-image: repeating-linear-gradient(45deg,
      var(--probe-stripe) 0 5px, var(--probe-gap) 5px 10px) !important; }
  ` });
  const win = await app.browserWindow(page);
  const sample = async (inverted) => {
    await probe.evaluate((style, inverted) => {
      const texture = Array.from(style.sheet.cssRules).at(-1).style;
      // Directly invert the diagonal texture so fractional device scales do not
      // align the entire scanline with a single phase of the blur's sample grid.
      texture.setProperty('--probe-stripe', inverted ? 'transparent' : 'var(--foreground)');
      texture.setProperty('--probe-gap', inverted ? 'var(--foreground)' : 'transparent');
    }, inverted);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return win.evaluate(async (w, rect) => {
      const image = await w.webContents.capturePage(rect);
      const bytes = image.resize({ width: rect.width, height: 1 }).toBitmap({ scaleFactor: 1 });
      // Native BGRA is premultiplied. Composite over neutral gray as on a desktop.
      return Array.from({ length: rect.width }, (_, x) =>
        bytes[x * 4 + 2] + 128 * (1 - bytes[x * 4 + 3] / 255));
    }, clip);
  };
  const contrast = async () => {
    // Invert the fine stripes in place. The wide gradient at the sidebar edge
    // is real blurred content and cancels out between these two frames.
    const original = await sample(false);
    const inverted = await sample(true);
    return original.reduce((sum, level, x) => sum + Math.abs(level - inverted[x]), 0) / original.length;
  };
  let disabled;
  try {
    const blurred = await contrast();
    disabled = await page.addStyleTag({ content: '.dropdown-content { backdrop-filter: none !important; }' });
    const sharp = await contrast();
    assert.ok(sharp > 24 && blurred < sharp * .15,
      `Menu over ${backdrop} must diffuse the stripes at ${JSON.stringify(clip)} (blurred ${blurred}, sharp ${sharp})`);
  } finally {
    if (disabled) await disabled.evaluate(el => el.remove());
    await probe.evaluate(el => el.remove());
    await win.dispose();
  }
}
