import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  isServerId, parseSelfHostedServerInput, selfHostedServerLimit,
  type SelfHostedServer, type SelfHostedServerInput, type SelfHostedServerList,
} from '../../contracts/selfHostedServers';
import { atomicFile } from '../atomicFile';
import { storedProfileDirectories } from '../storedProfileDirectories';
import { systemCredentialEncryption, type CredentialEncryption } from '../auth/storage';

export class InvalidServerRecord extends Error {
  constructor() { super('自建服务器记录无效，请移除后重新添加。'); }
}
export class ServerEditError extends Error {}
const limit = 512 * 1024;
type Config = Omit<SelfHostedServer, 'hasToken'>;
type Entry = { config: Config; hasToken: boolean; ciphertext: string };
type Document = { selected: string | null; servers: Entry[] };
export interface ServerAccess {
  config: Config;
  /** Empty when the server needs no token. Never leaves the main process. */
  token: string;
}
const checkToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[!-~]{0,4096}$/.test(value);
const sameConfig = (a: unknown, b: Config) => JSON.stringify(a) === JSON.stringify(b);

function parseConfig(value: unknown): Config {
  const config = parseSelfHostedServerInput(value);
  if (!config.id) throw new InvalidServerRecord();
  return config as Config;
}

/** Public metadata is listed without opening the OS vault. Each token is encrypted together
 * with its configuration, so editing the metadata cannot send a token to another address. */
export class SelfHostedServerStore {
  private readonly file: string;
  private readonly lifetime = new AbortController();
  private writes = Promise.resolve();

  constructor(root: string, private encryption: CredentialEncryption = systemCredentialEncryption) {
    this.file = path.join(root, 'auth-data', 'self-hosted.json');
  }

  private async load(): Promise<Document> {
    this.lifetime.signal.throwIfAborted();
    const handle = await open(this.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    if (!handle) return { selected: null, servers: [] };
    let contents: string;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > limit) throw new InvalidServerRecord();
      contents = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
    let value: any;
    try { value = JSON.parse(contents); } catch { throw new InvalidServerRecord(); }
    if (value?.version !== 1 || !Array.isArray(value.servers) || value.servers.length > selfHostedServerLimit * 2 ||
      (value.selected !== null && !isServerId(value.selected))) throw new InvalidServerRecord();
    const servers: Entry[] = value.servers.map((entry: any) => {
      if (typeof entry?.ciphertext !== 'string' || typeof entry.hasToken !== 'boolean')
        throw new InvalidServerRecord();
      return { config: parseConfig(entry.config), hasToken: entry.hasToken, ciphertext: entry.ciphertext };
    });
    if (new Set(servers.map((entry) => entry.config.id)).size !== servers.length) throw new InvalidServerRecord();
    const selected = servers.some((entry) => entry.config.id === value.selected && entry.config.kind === 'model')
      ? value.selected as string : null;
    return { selected, servers };
  }

  private change<T>(operation: (document: Document) => Promise<T>, signal?: AbortSignal) {
    const active = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    const next = this.writes.then(async () => {
      active.throwIfAborted();
      const document = await this.load();
      const result = await operation(document);
      active.throwIfAborted();
      const value = JSON.stringify({ version: 1, ...document });
      if (Buffer.byteLength(value) > limit) throw new InvalidServerRecord();
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await atomicFile(this.file, value, active);
      return result;
    });
    this.writes = next.then(() => {}, () => {});
    return next;
  }

  async list(): Promise<SelfHostedServerList> {
    await this.writes;
    const { selected, servers } = await this.load();
    return { selected, servers: servers.map(({ config, hasToken }) => ({ ...config, hasToken })) };
  }

  private async open(entry: Entry, decrypt: CredentialEncryption['decrypt'] = value => this.encryption.decrypt(value)): Promise<ServerAccess> {
    const decrypted = await decrypt(Buffer.from(entry.ciphertext, 'base64'));
    this.lifetime.signal.throwIfAborted();
    let data: any;
    try { data = JSON.parse(decrypted); } catch { throw new InvalidServerRecord(); }
    if (!sameConfig(data?.config, entry.config) || !checkToken(data?.token) ||
      (data.token !== '') !== entry.hasToken) throw new InvalidServerRecord();
    return { config: entry.config, token: data.token };
  }

  async read(id: string, decrypt?: CredentialEncryption['decrypt']): Promise<ServerAccess | null> {
    await this.writes;
    const entry = (await this.load()).servers.find((item) => item.config.id === id);
    return entry ? this.open(entry, decrypt) : null;
  }

  private async editToken(previous: Entry | undefined, input: SelfHostedServerInput, token: string | null) {
    if (!previous) throw new ServerEditError('该服务器已被移除，请重新添加。');
    if (previous.config.kind !== input.kind) throw new ServerEditError('服务器配置无效。');
    if (token !== null) return token;
    // Both URLs come from parseSelfHostedServerInput, including scheme, port and base path.
    if (previous.hasToken && previous.config.url !== input.url)
      throw new ServerEditError('服务地址已变更。请重新输入访问令牌，或先移除已保存的令牌。');
    return (await this.open(previous)).token;
  }

  async tokenForVerification(input: SelfHostedServerInput, token: string) {
    if (!input.id) return token;
    await this.writes;
    const entry = (await this.load()).servers.find(item => item.config.id === input.id);
    return this.editToken(entry, input, token || null);
  }

  /** A null token retains a saved token only for its original recipient. */
  save(input: SelfHostedServerInput, token: string | null, signal?: AbortSignal) {
    return this.change(async (document) => {
      if (token !== null && !checkToken(token)) throw Error('访问令牌格式无效。');
      const previous = input.id ? document.servers.find((entry) => entry.config.id === input.id) : undefined;
      if (!input.id && document.servers.filter((entry) => entry.config.kind === input.kind).length >= selfHostedServerLimit)
        throw Error(`最多可添加 ${selfHostedServerLimit} 个服务器。`);
      const config = parseConfig({ ...input, id: input.id ?? randomUUID() });
      const secret = input.id ? await this.editToken(previous, config, token) : token ?? '';
      const encrypted = await this.encryption.encrypt(JSON.stringify({ config, token: secret }));
      const entry = { config, hasToken: secret !== '', ciphertext: Buffer.from(encrypted).toString('base64') };
      document.servers = previous
        ? document.servers.map((item) => item === previous ? entry : item)
        : [...document.servers, entry];
      return config.id;
    }, signal);
  }

  remove(id: string) {
    return this.change(async (document) => {
      document.servers = document.servers.filter((entry) => entry.config.id !== id);
      if (document.selected === id) document.selected = null;
    });
  }

  select(id: string) {
    return this.change(async (document) => {
      if (!document.servers.some((entry) => entry.config.id === id && entry.config.kind === 'model'))
        throw Error('该服务器已被移除，请刷新后重试。');
      document.selected = id;
    });
  }

  dispose() {
    this.lifetime.abort();
    return this.writes;
  }
}

/** Verify every account's encrypted server record before retiring a historical system key. */
export async function readSelfHostedServerRecords(root: string, decrypt: CredentialEncryption['decrypt']) {
  let found = false;
  for await (const profile of storedProfileDirectories(root)) {
    const directory = path.join(profile, 'auth-data');
    const file = path.join(directory, 'self-hosted.json');
    const missing = (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    };
    const parent = await lstat(directory).catch(missing);
    if (!parent) continue;
    if (!parent.isDirectory() || await realpath(directory) !== directory) throw new InvalidServerRecord();
    const entry = await lstat(file).catch(missing);
    if (!entry) continue;
    if (!entry.isFile() || await realpath(file) !== file) throw new InvalidServerRecord();
    const store = new SelfHostedServerStore(profile);
    try {
      for (const server of (await store.list()).servers) {
        if (!(await store.read(server.id, decrypt))) throw new InvalidServerRecord();
        found = true;
      }
    } finally {
      await store.dispose();
    }
  }
  return found;
}
