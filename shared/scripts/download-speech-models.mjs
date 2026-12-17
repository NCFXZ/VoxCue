import workspace from './workspace.mjs';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { sileroModel, sileroLicense } from './silero-assets.mjs';
import { cachedPublicFile } from './public-model-cache.mjs';
import { speechFiles } from '../electron/backend/components/speech-files.ts';
const root = path.join(workspace.sharedRoot, 'local-models/speech');
const revision = '8e40c43232a1c5c66c82111efc5820d3accca11b';
const base = `https://huggingface.co/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en/resolve/${revision}/`;
const descriptor = name => {
  const entry = speechFiles.find(item => item.path === 'speech/' + name);
  if (!entry) throw Error('Missing fixed speech asset digest: ' + name);
  return entry;
};
const manifest = {
  asr: {
    name: 'streaming-paraformer-bilingual-zh-en INT8',
    revision,
    license: 'Apache-2.0',
    source: base,
  },
  vad: { name: 'Silero VAD release asset 271935959 (2025-07-11)', license: 'MIT' },
  files: {},
};
const licenses = {
  'LICENSE-sherpa.txt': 'https://raw.githubusercontent.com/k2-fsa/sherpa-onnx/v1.13.8/LICENSE',
  [sileroLicense.name]: sileroLicense.url,
};
for (const [name, url] of Object.entries({
  'encoder.int8.onnx': base + 'encoder.int8.onnx',
  'decoder.int8.onnx': base + 'decoder.int8.onnx',
  'tokens.txt': base + 'tokens.txt',
  'README.md': base + 'README.md',
  [sileroModel.name]: sileroModel.url,
  ...licenses,
})) {
  const { sha256: expected } = descriptor(name);
  const file = path.join(root, name);
  let bytes;
  try {
    bytes = await readFile(file);
    if (createHash('sha256').update(bytes).digest('hex') !== expected)
      bytes = undefined;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!bytes) {
    await mkdir(root, { recursive: true });
    const cached = await cachedPublicFile(expected, async temporary => {
      const r = await fetch(url);
      if (!r.ok) throw Error(`${name}: HTTP ${r.status}`);
      await writeFile(temporary, Buffer.from(await r.arrayBuffer()), { flag: 'wx' });
    }, { recoverCorrupt: true });
    bytes = await readFile(cached);
    if (createHash('sha256').update(bytes).digest('hex') !== expected)
      throw Error('Model checksum mismatch: ' + name);
    const temporary = file + '.' + randomUUID() + '.part';
    try {
      await writeFile(temporary, bytes, { flag: 'wx' });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  if (!(name in licenses)) manifest.files[name] = {
    bytes: bytes.length, sha256: expected,
    upstreamSha256: ['README.md', 'tokens.txt'].includes(name) ? null : expected, url,
  };
  console.log(name, bytes.length, expected);
}
const file = path.join(root, 'manifest.json');
const serialized = JSON.stringify(manifest, null, 2);
const previous = await readFile(file, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (previous !== serialized) await writeFile(file, serialized);
