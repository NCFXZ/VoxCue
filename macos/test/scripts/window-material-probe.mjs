import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';

export const materialProbe = path.join(testRoot, 'window-material-probe.node');
execFileSync('/usr/bin/xcrun', [
  'clang++',
  '-std=c++17',
  '-fobjc-arc',
  '-DNAPI_VERSION=8',
  '-bundle',
  '-undefined',
  'dynamic_lookup',
  '-arch',
  'arm64',
  '-mmacosx-version-min=14.2',
  '-I',
  path.resolve('.cache/node-api-headers'),
  'test/fixtures/window-material-probe.mm',
  '-framework',
  'AppKit',
  '-o',
  materialProbe,
]);
execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', materialProbe], { stdio: 'pipe' });
