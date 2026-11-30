import { execFileSync } from 'node:child_process';
import path from 'node:path';
import workspace from '../../../shared/scripts/workspace.mjs';
import { testRoot } from '../../../shared/test/scripts/test-workspace.mjs';

export function buildSecureInputFixture() {
  const root = workspace.platformRoot;
  const compile = (source, name) => {
    const output = path.join(testRoot, name);
    execFileSync('/usr/bin/xcrun', ['clang++', '-std=c++17', '-fobjc-arc', '-DNAPI_VERSION=8', '-bundle',
      '-undefined', 'dynamic_lookup', '-arch', 'arm64', '-mmacosx-version-min=14.2',
      '-I', path.join(root, '.cache/node-api-headers'), path.join(root, source), '-framework', 'AppKit', '-o', output]);
    return output;
  };
  const binding = compile('native/SecureInput.mm', 'VoxCue.SecureInput.node');
  const probe = compile('test/fixtures/secure-input-probe.mm', 'secure-input-probe.node');
  // Only the Mac adapter's secure-input require is redirected. All UI, IPC and
  // disposal paths stay live and no running development app's binary is replaced.
  return `
const adapterPath = require.resolve(${JSON.stringify(path.join(root, 'dist-electron/macos/electron/apiKeyPrompt.js'))});
const input = require(adapterPath);
const adapterModule = require.cache[adapterPath];
const originalRequire = adapterModule.require.bind(adapterModule);
adapterModule.require = id => id === ${JSON.stringify(path.join(root, 'native/bin/VoxCue.SecureInput.node'))}
  ? require(${JSON.stringify(binding)}) : originalRequire(id);
const secureInputProbe = require(${JSON.stringify(probe)}).probe;
`;
}
