import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicFile } from '../atomicFile';
import { isSpeechApiProvider, resolveSpeechApiRegion, type SpeechApiProvider, type SpeechApiRegion,
  type SpeechApiUsage } from '../../contracts/speechApi';

type Record = { usage: SpeechApiUsage; ids: string[] };
const validCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** This profile's locally submitted recognition requests, without audio, text or credentials. */
export class SpeechUsageLedger {
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private failures = new Map<string, Error>();
  constructor(private directory: string) {}
  private file(provider: SpeechApiProvider, region?: SpeechApiRegion) {
    if (!isSpeechApiProvider(provider)) throw Error('无效的语音服务。');
    const selected = resolveSpeechApiRegion(provider, region);
    const key = createHash('sha256').update(JSON.stringify([provider, selected ?? null])).digest('hex');
    return path.join(this.directory, key + '.json');
  }
  private async read(file: string): Promise<Record> {
    try {
      const data = await readFile(file, 'utf8');
      if (Buffer.byteLength(data) > 128 * 1024) throw Error();
      const record = JSON.parse(data);
      if (!record?.usage || !validCount(record.usage.requests) || !validCount(record.usage.audioMs) ||
        (record.usage.updatedAt !== undefined && !validCount(record.usage.updatedAt)) ||
        !Array.isArray(record.ids) || record.ids.length > 1000 ||
        record.ids.some((id: unknown) => typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id))) throw Error();
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { usage: { requests: 0, audioMs: 0 }, ids: [] };
      throw Error('语音用量记录损坏或无法读取，请检查本机存储。');
    }
  }
  async get(provider: SpeechApiProvider, region?: SpeechApiRegion): Promise<SpeechApiUsage> {
    if (this.closed) throw Error('语音用量记录已关闭。');
    const file = this.file(provider, region);
    await this.queue;
    const failure = this.failures.get(file);
    if (failure) throw failure;
    return (await this.read(file)).usage;
  }
  async add(provider: SpeechApiProvider, region: SpeechApiRegion | undefined, id: string, audioMs: number) {
    if (this.closed) throw Error('语音用量记录已关闭。');
    const file = this.file(provider, region);
    if (typeof id !== 'string' || !/^[\w-]{1,100}$/.test(id) ||
      !Number.isFinite(audioMs) || audioMs < 0 || audioMs > 60000) throw Error('无效的语音用量。');
    const operation = this.queue.then(async () => {
      const record = await this.read(file);
      if (record.ids.includes(id)) return;
      const usage: SpeechApiUsage = { requests: record.usage.requests + 1,
        audioMs: record.usage.audioMs + Math.round(audioMs), updatedAt: Date.now() };
      if (!validCount(usage.requests) || !validCount(usage.audioMs)) throw Error('无效的语音用量。');
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await atomicFile(file, JSON.stringify({ usage, ids: [...record.ids, id].slice(-1000) }));
      this.failures.delete(file);
    });
    this.queue = operation.catch(() => { this.failures.set(file, Error('语音用量保存失败，请检查本机存储。')); });
    return operation;
  }
  async dispose() {
    this.closed = true;
    await this.queue;
  }
}
