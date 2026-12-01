import assert from 'node:assert/strict';

export async function assertFixedUiZoom(app, page) {
  if (process.env.VOXCUE_TEST_SCALE_FACTOR)
    assert.equal(await page.evaluate(() => devicePixelRatio), Number(process.env.VOXCUE_TEST_SCALE_FACTOR));
  for (const key of [
    'Control+-',
    'Control+=',
    'Control+Shift+=',
    'Control+0',
    ...(process.platform === 'darwin' ? ['Meta+-', 'Meta+=', 'Meta+Shift+=', 'Meta+0'] : []),
  ]) {
    await page.keyboard.press(key);
    assert.equal(
      await app.evaluate(
        ({ BrowserWindow }, url) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.webContents.getURL() === url)
            .webContents.getZoomFactor(),
        page.url(),
      ),
      1,
    );
  }
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Input.synthesizePinchGesture', {
      x: 180,
      y: 160,
      scaleFactor: 1.5,
      relativeSpeed: 800,
      gestureSourceType: 'touch',
    });
    assert.equal(await page.evaluate(() => visualViewport.scale), 1);
  } finally {
    await session.detach();
  }
}
