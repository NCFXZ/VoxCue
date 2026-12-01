import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import workspace from '../../../shared/scripts/workspace.mjs';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';
import { requireUnlockedDesktop } from './desktop-session.mjs';

export function buildAppKitHitProbe() {
  const probe = path.join(testRoot, 'login-hit-probe.node');
  execFileSync('/usr/bin/xcrun', [
    'clang++', '-std=c++17', '-fobjc-arc', '-DNAPI_VERSION=8', '-bundle', '-undefined', 'dynamic_lookup',
    '-arch', 'arm64', '-mmacosx-version-min=14.2', '-I', path.join(workspace.platformRoot, '.cache/node-api-headers'),
    path.join(workspace.platformRoot, 'test/fixtures/login-hit-probe.mm'), '-framework', 'AppKit', '-o', probe,
  ]);
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', probe], { stdio: 'pipe' });
  return probe;
}

export function ownedAppKitPoint(app, windowId, profile, probe) {
  assert.ok(profile.startsWith(testRoot + path.sep));
  return async (point, click = false) => {
    requireUnlockedDesktop();
    return app.evaluate(({ app, BrowserWindow }, { probe, point, windowId, profile, click }) => {
      const window = BrowserWindow.fromId(windowId);
      if (app.getPath('userData') !== profile || !window || window.isDestroyed())
        throw Error('Expected the original owned synthetic window');
      const load = process.getBuiltinModule('module').createRequire(app.getAppPath() + '/package.json');
      const binding = load(probe);
      const sample = click ? binding.click : binding.probe;
      return JSON.parse(sample(window.getNativeWindowHandle(), point.x, point.y));
    }, { probe, point, windowId, profile, click });
  };
}

export function ownedAppKitHitTest(app, windowId, profile, probe) {
  const sample = ownedAppKitPoint(app, windowId, profile, probe);
  return async (point, expected, label) => {
    const deadline = Date.now() + 5000;
    let state;
    do {
      state = await sample(point);
      if (state.nativeHit && state.contentReceivesMouse === expected) return state;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.fail(label + ': ' + JSON.stringify({ point, expected, state }));
  };
}
