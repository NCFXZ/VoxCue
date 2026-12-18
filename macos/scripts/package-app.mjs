import workspace from '../../shared/scripts/workspace.mjs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { sparkleTools } from './sparkle-tools.mjs';
const root = workspace.platformRoot;
const require = workspace.platformRequire;
const { packager } = await import(require.resolve('@electron/packager'));
import { signMacApp } from './sign-app.mjs';
import { loadDevelopmentSigning } from './development-signing.mjs';
import { prepareSilero } from './prepare-silero.mjs';
import { buildQwen } from './build-qwen.mjs';
import { buildVaultCredentials } from './build-vault-credentials.mjs';
import { stageRuntimeDependencies } from './runtime-dependencies.mjs';
import { chineseAudioUsageDescriptions, localizeUsageDescriptions } from './localize-usage-descriptions.mjs';
import {
  verifyBundledProviderRuntimes,
  verifyWorkerModules,
  workerAsarOptions,
} from './worker-asar.mjs';
import { prepareProductionRuntime } from './production-runtime.mjs';
import { numberedBuildReplicas } from './numbered-build-replicas.mjs';
const yaml = (await import('node:module')).createRequire(
  require.resolve('electron-updater/package.json'),
)('js-yaml');
const overrides =
  yaml.load(await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).overrides ?? {};
const includedDependency = (owner, dependency) => overrides[`${owner}>${dependency}`] !== '-';

export async function buildMacApp(output, publicKey) {
  const { releaseRepository } = require(
    path.join(root, 'dist-electron/shared/electron/backend/updates/releases.js'),
  );
  const { createMobileAssets } = require(
    path.join(root, 'dist-electron/shared/electron/backend/remoteConnection/assets.js'),
  );
  await createMobileAssets(path.join(root, 'dist')).read('/');
  // Fail before packaging if the established identity is unavailable; never rotate
  // it or fall back to ad-hoc. The separate Sparkle Ed25519 identity is unchanged.
  const signing = await loadDevelopmentSigning();
  await buildVaultCredentials();
  await buildQwen();
  await using sparkle = await sparkleTools(path.dirname(output));
  const tools = sparkle.path;
  const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
  const dependencyRoot = await stageRuntimeDependencies(output);
  const paths = await packager({
    dir: root,
    tmpdir: path.join(output, 'packager-temp'),
    out: output,
    name: 'VoxCue',
    platform: 'darwin',
    arch: 'arm64',
    electronVersion: require('electron/package.json').version,
    appBundleId: 'com.voxcue.app',
    appVersion: version,
    buildVersion: version,
    icon: path.join(root, 'public/voxcue.icns'),
    appCopyright: 'Copyright © VoxCue contributors',
    overwrite: false,
    prune: false,
    extendInfo: {
      LSMinimumSystemVersion: '14.2',
      ...chineseAudioUsageDescriptions,
      NSScreenCaptureUsageDescription: 'VoxCue 仅在你点击截图按钮时捕获当前屏幕，不持续录屏。',
      SUPublicEDKey: publicKey,
      SUEnableAutomaticChecks: false,
      SUAutomaticallyUpdate: false,
      SUEnableSystemProfiling: false,
      NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
    },
    asar: workerAsarOptions,
    ignore: [
      /\.map$/,
      /^\/node_modules(?:\/|$)/,
      /^\/(?!dist(?:\/|$)|dist-electron(?:\/|$)|package\.json$)/,
    ],
    afterCopy: [
      async ({ buildPath }) => {
        const built = [];
        for (const name of ['dist', 'dist-electron']) {
          const files = await readdir(path.join(buildPath, name), {
            recursive: true,
            withFileTypes: true,
          });
          for (const file of files) {
            if (file.isFile())
              built.push('/' + path.relative(buildPath, path.join(file.parentPath, file.name)));
          }
        }
        // Filter only the packager's private copy. Source and build outputs are untouched.
        for (const entry of await numberedBuildReplicas(built)) await rm(path.join(buildPath, entry));
        await cp(path.join(workspace.sharedRoot, 'public'), path.join(buildPath, 'public'), {
          recursive: true,
        });
        for (const brand of ['voxcue.png', 'voxcue.icns'])
          await cp(path.join(root, 'public', brand), path.join(buildPath, 'public', brand));
        // Only runtime identity is shipped; developer commands and dependencies are not application data.
        await writeFile(
          path.join(buildPath, 'package.json'),
          JSON.stringify({
            name: 'voxcue',
            productName: 'VoxCue',
            version,
            main: 'dist-electron/shared/electron/main.js',
            type: 'commonjs',
          }),
        );
        const copied = new Set();
        async function copyPackage(name, from = dependencyRoot) {
          // Installed vendor packages stay intact; only the application copy is made lean.
          if (name === 'onnxruntime-web') return;
          let resolved;
          const require = createRequire(path.join(from, 'package.json'));
          try {
            resolved = require.resolve(name + '/package.json');
          } catch {
            for (const nodePath of require.resolve.paths(name) ?? []) {
              try {
                const file = path.join(nodePath, name, 'package.json');
                const json = JSON.parse(await readFile(file, 'utf8'));
                if (json.name === name) {
                  resolved = file;
                  break;
                }
              } catch {}
            }
          }
          if (!resolved) throw Error('Missing dependency ' + name);
          const source = path.dirname(resolved),
            pkg = JSON.parse(await readFile(resolved, 'utf8'));

          const matches = (list, value) =>
            !list ||
            (!list.includes('!' + value) &&
              (!list.some((item) => !item.startsWith('!')) || list.includes(value)));
          if (!matches(pkg.os, 'darwin') || !matches(pkg.cpu, 'arm64')) return;
          // Mirror the configured hoisted layout, including nested version conflicts.
          // A package is copied once; flattening different ONNX versions would be incorrect.
          const relative = path.relative(path.join(dependencyRoot, 'node_modules'), source);
          if (relative.startsWith('..') || path.isAbsolute(relative))
            throw Error('Dependency escapes local hoisted node_modules: ' + name);
          const destination = path.join(buildPath, 'node_modules', relative);
          if (copied.has(destination)) return;
          copied.add(destination);
          // The arm64 binding loads @rpath/libonnxruntime.1.dylib. This release
          // also ships the same library under its full version in the npm tarball.
          const onnx = 'bin/napi-v6/darwin/arm64/libonnxruntime.1';
          const duplicate = pkg.name === 'onnxruntime-node' && pkg.version === '1.30.0' &&
            (await readFile(path.join(source, onnx + '.dylib'))).equals(
              await readFile(path.join(source, onnx + '.30.0.dylib')));
          await mkdir(path.dirname(destination), { recursive: true });
          await cp(source, destination, {
            recursive: true,
            filter: (p) => {
              const relative = path.relative(source, p).replaceAll('\\', '/');
              return (
                !relative.startsWith('node_modules') &&
                !/\.(?:[cm]?js|ts)\.map$/.test(relative) &&
                !(duplicate && relative === onnx + '.30.0.dylib') &&
                !/^bin\/napi-v6\/(?:win32|linux)/.test(relative) &&
                !/^bin\/napi-v6\/darwin\/x64/.test(relative)
              );
            },
          });
          for (const dependency of Object.keys(pkg.dependencies ?? {}))
            if (includedDependency(pkg.name, dependency)) await copyPackage(dependency, source);
          // LanceDB requires apache-arrow as a runtime peer rather than an owned dependency.
          for (const dependency of Object.keys(pkg.peerDependencies ?? {})) {
            try {
              await copyPackage(dependency, source);
            } catch (error) {
              if (!pkg.peerDependenciesMeta?.[dependency]?.optional) throw error;
            }
          }
          for (const dependency of Object.keys(pkg.optionalDependencies ?? {})) {
            if (!includedDependency(pkg.name, dependency)) continue;
            try {
              await copyPackage(dependency, source);
            } catch (e) {
              if (
                !String(e).includes('Cannot find module') &&
                !String(e).includes('Missing dependency')
              )
                throw e;
            }
          }
        }
        for (const name of [
          '@openai/codex',
          '@openai/codex-darwin-arm64',
          '@microsoft/copilot-sdk',
          '@microsoft/copilot-sdk-darwin-arm64',
          'jose',
          'ws',
          'adm-zip',
          'electron-updater',
          'sherpa-onnx-node',
          'sherpa-onnx-darwin-arm64',
          '@ennuicastr/webrtcaec3.js',
          '@lancedb/lancedb',
          '@huggingface/transformers',
          // The Transformers CJS bundle imports this directly, outside its declared dependencies.
          'onnxruntime-common',
          'pdf-parse',
          'mammoth',
          'word-extractor',
          'chardet',
          'sharp',
        ])
          await copyPackage(name);
      },
    ],
  }).finally(() => rm(dependencyRoot, { recursive: true, force: true }));
  if (paths.length !== 1) throw Error('Expected one arm64 application');
  const app = path.join(paths[0], 'VoxCue.app');
  const contents = path.join(app, 'Contents');
  const resources = path.join(contents, 'Resources');
  const archive = path.join(resources, 'app.asar');
  await verifyWorkerModules(archive);
  await verifyBundledProviderRuntimes(archive);
  await localizeUsageDescriptions(app);
  await cp(
    path.join(tools, 'Sparkle.framework'),
    path.join(contents, 'Frameworks/Sparkle.framework'),
    { recursive: true, verbatimSymlinks: true },
  );
  await mkdir(path.join(resources, 'native'), { recursive: true });
  await prepareSilero(path.join(resources, 'native'), path.join(resources, 'licenses'));
  for (const name of [
    'VoxCue.Audio',
    'VoxCue.AudioClock.node',
    'VoxCue.ScreenPermission.node',
    'VoxCue.SecureInput.node',
    'VoxCue.WindowCursor.node',
    'VoxCue.Updater.node',
    'VoxCue',
  ])
    await cp(path.join(root, 'native/bin', name), path.join(resources, 'native', name));
  // Only the build's authenticated canonical file set enters the application.
  // File Provider may retain numbered copies; they are never runtime resources.
  const qwenRoot = path.join(root, 'native/bin/qwen');
  const qwenBuild = JSON.parse(await readFile(path.join(qwenRoot, 'build.json'), 'utf8'));
  for (const file of Object.keys(qwenBuild.files)) {
    const destination = path.join(resources, 'native/qwen', file);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(qwenRoot, file), destination);
  }
  await writeFile(
    path.join(resources, 'voxcue-components.json'),
    JSON.stringify({ schemaVersion: 1 }),
  );
  await writeFile(
    path.join(resources, 'voxcue-update.json'),
    JSON.stringify({ protocol: 1, repository: releaseRepository, publicKey }),
  );
  await mkdir(path.join(resources, 'licenses'), { recursive: true });
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md'])
    await cp(path.join(workspace.repositoryRoot, file), path.join(resources, 'licenses', file));
  await cp(path.join(tools, 'LICENSE'), path.join(resources, 'licenses/Sparkle.txt'));
  await prepareProductionRuntime(app, signing);
  // Keychain continuity uses our fixed certificate; update authenticity still uses Ed25519.
  await signMacApp(app, { signing });
  return app;
}
