import workspace from '../../shared/scripts/workspace.mjs';
import { buildMacApp } from './package-app.mjs';
import { updateSigningKey } from './update-signing.mjs';
import { sparkleTools } from './sparkle-tools.mjs';
import { createMacDmg } from './dmg.mjs';
import { createMacDeltas } from './create-mac-delta.mjs';
import { localSigningCertificate, verifyLocalApp } from './development-signing.mjs';
import { mkdtemp, mkdir, rm, readFile, writeFile, stat, lstat, realpath } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
const root = workspace.platformRoot;
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw result.error ?? Error(`${command}: ${result.signal ?? result.stderr}`);
  return result.stdout;
};
const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
export async function packageInstaller(output = path.join(root, 'release', version), deltaFrom = []) {
  const baselines = typeof deltaFrom === 'string' ? [deltaFrom] : deltaFrom;
  if (!Array.isArray(baselines) || baselines.length > 2 ||
      baselines.some((directory) => typeof directory !== 'string' || !directory.trim()))
    throw Error('Specify up to two signed Mac release directories with --delta-from=<path>');
  if (await lstat(output).catch(() => false))
    throw Error('Release output already exists; do not overwrite an existing release');
  const { key, publicKey, privateKeyFile } = await updateSigningKey();
  const stage = await realpath(await mkdtemp(path.join(os.tmpdir(), 'voxcue-package-')));
  let completed = false;
  let ownsOutput = false;
  async function cleanup() {
    await rm(stage, { recursive: true, force: true });
    if (!completed && ownsOutput) await rm(output, { recursive: true, force: true });
  }
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      void cleanup().finally(() => process.exit(1));
    });
  try {
    await using sparkle = await sparkleTools(stage);
    await mkdir(path.dirname(output), { recursive: true });
    await mkdir(output);
    ownsOutput = true;
    const app = await buildMacApp(path.join(stage, 'bundle'), publicKey);
    verifyLocalApp(app, await localSigningCertificate(), 'com.voxcue.app');
    const filename = `VoxCue-${version}-arm64.zip`;
    const zip = path.join(output, filename);
    run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
    const edSignature = run(path.join(sparkle.path, 'bin/sign_update'), [
      '--ed-key-file',
      privateKeyFile,
      '-p',
      zip,
    ]).trim();
    if (!/^[A-Za-z0-9+/]{86}==$/.test(edSignature)) throw Error('Invalid Sparkle signing output');
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(zip)) hash.update(chunk);
    const file = {
      url: filename,
      size: (await stat(zip)).size,
      sha512: hash.digest('base64'),
      edSignature,
    };
    const minimumSystemVersion = '14.2';
    const payload = Buffer.from(
      JSON.stringify([
        'voxcue-macos-update-v1',
        version,
        file.url,
        file.size,
        file.sha512,
        file.edSignature,
        minimumSystemVersion,
      ]),
    );
    file.voxcueSignature = sign(null, payload, key).toString('base64');
    Object.assign(file, await createMacDeltas(baselines, zip, { ...file, version }, key, publicKey));
    await writeFile(
      path.join(output, 'latest-mac.yml'),
      JSON.stringify({ version, minimumSystemVersion, files: [file] }, null, 2) + '\n',
    );
    await createMacDmg(app, path.join(output, `VoxCue-${version}-arm64.dmg`), stage, version);
    completed = true;
    console.log(`Created signed-update ZIP, DMG, latest-mac.yml and ${baselines.length} differential plan(s) in ${output}`);
  } finally {
    await cleanup();
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const prefix = '--delta-from=';
  const baselines = process.argv.slice(2)
    .filter((arg) => arg === '--delta-from' || arg.startsWith(prefix))
    .map((arg) => arg.slice(prefix.length));
  await packageInstaller(undefined, baselines);
}
