import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { componentLeaseAbsent, holdComponentLease, validComponentLease } from './lease';

interface Owner {
  kind: string;
  version: number;
  lease: string;
  stage?: string;
  target?: string;
  identity?: string;
  allocated?: boolean;
}
const invalid = () => Error('Component stage ownership changed');
const receipt = (stage: string) => path.join(stage, '.owner.json');
const absent = (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; };
const create = (file: string, raw: string) => writeFile(file, raw, { flag: 'wx', mode: 0o600 });

async function directoryIdentity(directory: string) {
  const stat = await lstat(directory, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || stat.birthtimeNs <= 0n ||
      (process.getuid && stat.uid !== BigInt(process.getuid()))) throw invalid();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}
async function readReceipt(file: string) {
  const info = await lstat(file).catch(absent);
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024 ||
      (process.getuid && info.uid !== process.getuid())) throw invalid();
  return readFile(file, 'utf8');
}

// Bind all further work to the original directory, even if someone copies the receipts.
function bind(stage: string, identity: string, inner: string, sibling?: string) {
  const marker = stage + '.owner.json';
  const check = async () => {
    if (await readReceipt(receipt(stage)) !== inner || await readReceipt(marker) !== sibling ||
        await directoryIdentity(stage) !== identity) throw invalid();
  };
  return {
    stage, check,
    async finish() {
      await check();
      if (sibling) await unlink(receipt(stage));
      else await rename(receipt(stage), marker);
      if (await directoryIdentity(stage) !== identity) throw invalid();
      await rmdir(stage);
      if (await readReceipt(marker) !== (sibling ?? inner)) throw invalid();
      await unlink(marker);
    },
  };
}
export type ComponentStage = ReturnType<typeof bind>;

export async function beginStage(root: string, id: string, target: string) {
  const stage = path.join(root, '.stage-' + id + '-' + randomUUID());
  const lease = randomBytes(16).toString('hex');
  const release = await holdComponentLease(lease);
  const marker = stage + '.owner.json';
  try {
    const allocation = { kind: 'voxcue-component-stage', version: 4, lease, stage: path.basename(stage), target };
    await create(marker, JSON.stringify(allocation));
    await mkdir(stage, { mode: 0o700 });
    const identity = await directoryIdentity(stage);
    const inner = JSON.stringify({ ...allocation, identity });
    const sibling = JSON.stringify({ ...allocation, identity, allocated: true });
    await create(receipt(stage), inner);
    if (await readReceipt(marker) !== JSON.stringify(allocation)) throw invalid();
    await unlink(marker);
    await create(marker, sibling);
    return { ...bind(stage, identity, inner, sibling), release };
  } catch (error) {
    await release();
    throw error;
  }
}

export async function abandonedStage(stage: string, siblingOnly: boolean) {
  const marker = stage + '.owner.json', name = path.basename(stage);
  const sibling = await readReceipt(marker);
  const identity = await directoryIdentity(stage).catch(absent);
  const outer: Owner | undefined = sibling === undefined ? undefined : JSON.parse(sibling);
  if (siblingOnly) {
    if (outer?.kind !== 'voxcue-component-stage' || ![3, 4].includes(outer.version) ||
        outer.stage !== name || !validComponentLease(outer.lease) ||
        !(await componentLeaseAbsent(outer.lease))) return;
    // A pre-allocation marker only covers an empty directory.
    if (identity) {
      if (outer.identity !== undefined && outer.identity !== identity) return;
      await rmdir(stage);
    }
    if (await readReceipt(marker) === sibling) await unlink(marker);
    return;
  }
  if (!identity) return;
  let inner = await readReceipt(receipt(stage));
  if (inner === undefined) {
    // An unbound legacy sibling alone cannot authorize any content in a reused path.
    if (outer?.allocated !== true || outer.version !== 4 || outer.identity !== identity) return;
    const { allocated, ...owner } = outer;
    inner = JSON.stringify(owner);
  }
  const owner: Owner = JSON.parse(inner);
  if (owner?.kind !== 'voxcue-component-stage' || ![2, 3, 4].includes(owner.version) ||
      (owner.stage !== undefined && owner.stage !== name) || !validComponentLease(owner.lease) ||
      (owner.version === 4 && (owner.stage !== name || owner.identity !== identity)) ||
      !(await componentLeaseAbsent(owner.lease))) return;
  if (sibling !== undefined && sibling !== JSON.stringify({ ...owner, allocated: true })) {
    // Allocation can stop between writing the bound receipt and replacing the empty-stage marker.
    const { identity: recorded, ...allocation } = owner;
    if (owner.version !== 4 || recorded !== identity || sibling !== JSON.stringify(allocation)) return;
    if (await directoryIdentity(stage) !== identity || await readReceipt(marker) !== sibling) return;
    await unlink(marker);
    return { ...bind(stage, identity, inner), owner };
  }
  if (await directoryIdentity(stage) !== identity) return;
  if (await readReceipt(receipt(stage)) === undefined) await create(receipt(stage), inner);
  return { ...bind(stage, identity, inner, sibling), owner };
}
