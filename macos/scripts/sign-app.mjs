import { readdir, open, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { loadDevelopmentSigning, signLocalCode, verifyLocalApp } from './development-signing.mjs';
import { verifyFixedVaultCredentials } from './build-vault-credentials.mjs';

const copilotRuntimeRoot =
  'Contents/Resources/app.asar.unpacked/node_modules/@microsoft/copilot-sdk-darwin-arm64/';
// A fixed local certificate keeps Keychain's designated requirement stable.
// Sign all Mach-O code and nested bundles from inside out, without signing model/data files.
export async function signMacApp(
  app,
  { signing, identifier = 'com.voxcue.app', preserveMetadata = false } = {},
) {
  signing ??= await loadDevelopmentSigning();
  const targets = [];
  const magic = new Set([
    'feedface',
    'feedfacf',
    'cefaedfe',
    'cffaedfe',
    'cafebabe',
    'bebafeca',
    'cafebabf',
    'bfbafeca',
  ]);
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(file);
        if (/\.(?:app|framework|xpc)$/.test(entry.name)) targets.push(file);
      } else if (entry.isFile()) {
        const handle = await open(file, 'r');
        try {
          const buffer = Buffer.alloc(4);
          const { bytesRead } = await handle.read(buffer, 0, 4, 0);
          if (bytesRead === 4 && magic.has(buffer.toString('hex'))) targets.push(file);
        } finally {
          await handle.close();
        }
      }
      // Framework symlinks are preserved, never followed outside the app.
    }
  }
  await visit(app);
  targets.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'voxcue-sign-policy-'));
  const policies = new Map();
  try {
    for (const file of [...targets, app]) {
      if (file === path.join(app, 'Contents/Resources/native/VoxCue')) {
        // Preserve the standalone helper's exact CDHash across application releases.
        await verifyFixedVaultCredentials(file, signing);
        continue;
      }
      const relative = path.relative(app, file).replaceAll(path.sep, '/');
      if (relative.startsWith(copilotRuntimeRoot)) {
        // Keep GitHub's signed launcher, native libraries and nested plugin together.
        // The outer VoxCue signature seals the original vendor bytes.
        execFileSync('/usr/bin/codesign', [
          '--verify', '--strict', '-R',
          '=anchor apple generic and certificate leaf[subject.OU] = "VEKTX9H2N7"',
          file,
        ]);
        continue;
      }
      const mainExecutable = file === app || relative === 'Contents/MacOS/VoxCue';
      const electronHost =
        mainExecutable ||
        /^Contents\/Frameworks\/VoxCue Helper(?: \((?:Renderer|GPU|Plugin)\))?\.app(?:\/Contents\/MacOS\/VoxCue Helper(?: \((?:Renderer|GPU|Plugin)\))?)?$/.test(
          relative,
        );
      const v8 =
        mainExecutable ||
        /^Contents\/Frameworks\/VoxCue Helper(?: \(Renderer\))?\.app(?:\/Contents\/MacOS\/VoxCue Helper(?: \(Renderer\))?)?$/.test(
          relative,
        );
      // The fixed self-signed certificate has no Team ID. A real HR dlopen
      // fixture rejects even libraries signed with this very certificate.
      // Limit this necessary exception to hosts that load sealed bundled code;
      // DYLD environment injection and unsigned executable memory stay disabled.
      const libraries =
        electronHost ||
        relative === 'Contents/Resources/native/qwen/voxcue-qwen' ||
        relative === 'Contents/Resources/native/qwen/python/bin/python3.12';
      const audioInput = mainExecutable || relative === 'Contents/Resources/native/VoxCue.Audio';
      const keys = preserveMetadata
        ? []
        : [
            v8 && 'com.apple.security.cs.allow-jit',
            libraries && 'com.apple.security.cs.disable-library-validation',
            audioInput && 'com.apple.security.device.audio-input',
          ].filter(Boolean);
      const policy = keys.join(',');
      if (policy && !policies.has(policy)) {
        const plist = path.join(temporary, `entitlements-${policies.size}.plist`);
        await writeFile(
          plist,
          '<?xml version="1.0"?><plist version="1.0"><dict>' +
            keys.map((key) => '<key>' + key + '</key><true/>').join('') +
            '</dict></plist>',
        );
        policies.set(policy, plist);
      }
      signLocalCode(file, signing, file === app ? identifier : undefined, {
        preserveMetadata,
        runtime: !preserveMetadata,
        entitlements: policies.get(policy),
      });
    }
    verifyLocalApp(app, signing, identifier);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
