import { app, type BrowserWindow } from 'electron';
import path from 'node:path';

function windowBinding() {
  const directory = app.isPackaged ? path.join(process.resourcesPath, 'native') : path.join(app.getAppPath(), 'native/bin');
  return require(path.join(directory, 'VoxCue.WindowCursor.node'));
}

export function styleUpdateSaveSheet(win: BrowserWindow) {
  windowBinding().styleUpdateSaveSheet(win.getNativeWindowHandle());
}

/** AppKit resizes the main window. Change only Chromium's cursor at its perimeter. */
export function prepareMainWindowCursor(win: BrowserWindow) {
  windowBinding().attach(win.getNativeWindowHandle());
  const contents = win.webContents;
  let cursor = '';
  let revision = 0;
  let key: string | undefined;

  const show = async (next: string) => {
    if (next === cursor) return;
    cursor = next;
    const current = ++revision;
    const previous = key;
    key = undefined;
    if (previous) await contents.removeInsertedCSS(previous);
    if (!next || current !== revision || contents.isDestroyed()) return;
    // Electron removes author sheets by key. The root ID gives this temporary
    // rule precedence over normal content cursors, including body-level portals.
    const scope = ':is(body, #root)';
    const inserted = await contents.insertCSS(
      `${scope}, ${scope} *, ${scope} *::before, ${scope} *::after { cursor: ${next} !important; }`,
    );
    if (contents.isDestroyed()) return;
    if (current === revision) key = inserted;
    else await contents.removeInsertedCSS(inserted);
  };
  const setCursor = (next: string) => {
    void show(next).catch(() => { /* The document may have navigated or closed. */ });
  };
  const reset = () => setCursor('');
  win.on('blur', reset);
  win.on('enter-full-screen', reset);
  contents.on('did-start-loading', reset);
  contents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseLeave') return reset();
    if (mouse.type !== 'mouseMove') return;
    if (!win.isResizable() || win.isFullScreen()) return reset();
    const [width, height] = win.getContentSize();
    const { x, y } = mouse;
    const left = x < 12, right = x >= width - 12;
    const top = y < 12, bottom = y >= height - 12;
    if (x < 0 || y < 0 || x >= width || y >= height) return reset();
    if ((left && top) || (right && bottom)) return setCursor('nwse-resize');
    if ((right && top) || (left && bottom)) return setCursor('nesw-resize');
    if (x < 4 || x >= width - 4) return setCursor('ew-resize');
    if (y < 4 || y >= height - 4) return setCursor('ns-resize');
    reset();
  });
}
