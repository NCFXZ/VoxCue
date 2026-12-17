import { createHash } from 'node:crypto';
import type { AuthSession } from '../contracts/auth';
import {
  parseSelfHostedServerInput,
  supportedSpeechServerProtocols,
  type SelfHostedServerKind,
  type SelfHostedServerStatus,
} from '../contracts/selfHostedServers';
import { publicFailure } from '../backend/chat/errors';
import type { ApiChatService } from '../backend/api/types';
import { ServerEditError, type SelfHostedServerStore, type ServerAccess } from '../backend/selfHosted/store';
import type { SpeechServerAccess } from '../contracts/speech';
import { serverConfigurationTarget, type CaptureOperations } from '../contracts/telemetryOperations';
import { observeConfiguration } from './configurationMetrics';

function recordFailure(error: unknown): never {
  if (error instanceof Error && 'path' in error) throw Error('无法访问本机自建服务器记录。');
  throw error;
}
const speechAccess = ({ config, token }: ServerAccess): SpeechServerAccess => ({
  protocol: config.protocol === 'streaming' ? 'funasr' : 'sentence',
  url: config.url,
  token,
  name: config.name,
  ...(config.model ? { model: config.model } : {}),
});

/** One instance per VoxCue profile. Only verified configurations reach the store. */
export class ProfileSelfHostedServers {
  private service?: ApiChatService & { takeDiscovery?(server: ServerAccess): SelfHostedServerStatus | undefined };
  private readonly lifetime = new AbortController();
  private mutation = false;
  private selectionEpoch = 0;
  private endpoints = new Map<string, string>();
  get destination() {
    const endpoint = this.selectedId && this.endpoints.get(this.selectedId);
    if (!endpoint) throw Error('请先在设置中启用自建服务器。');
    return 'self-hosted:' + createHash('sha256').update(JSON.stringify([this.selectedId, endpoint])).digest('hex');
  }
  /** Last known model server choice, for synchronous change guards. */
  selectedId: string | null = null;
  constructor(
    private store: Pick<SelfHostedServerStore, 'list' | 'read' | 'tokenForVerification' | 'save' | 'remove' | 'select' | 'dispose'>,
    private ports: {
      captureOperations?: CaptureOperations;
      chat(access: () => Promise<ServerAccess>): ApiChatService;
      models(access: ServerAccess, signal: AbortSignal): Promise<unknown[]>;
      probe(access: ServerAccess, signal: AbortSignal): Promise<SelfHostedServerStatus>;
      verifySpeech(access: SpeechServerAccess, signal: AbortSignal): Promise<void>;
    },
  ) {}

  async list() {
    for (;;) {
      const epoch = this.selectionEpoch;
      const value = await this.store.list().catch(recordFailure);
      this.lifetime.signal.throwIfAborted();
      // An atomic selection write can finish while this read still holds the old file.
      if (epoch !== this.selectionEpoch) continue;
      this.selectedId = value.selected;
      this.endpoints = new Map(value.servers.map(({ id, url }) => [id, url]));
      return value;
    }
  }
  busy() {
    return this.mutation;
  }
  private async selected() {
    this.lifetime.signal.throwIfAborted();
    const { selected } = await this.list();
    const access = selected ? await this.store.read(selected).catch(recordFailure) : null;
    this.lifetime.signal.throwIfAborted();
    if (!access || access.config.kind !== 'model') throw Error('请先在设置中启用自建服务器。');
    return access;
  }
  async session(): Promise<AuthSession | null> {
    const access = await this.selected().catch(() => null);
    return access && {
      mode: 'self-hosted',
      user: { id: access.config.id, name: access.config.name, email: '' },
      expiresAt: null,
    };
  }
  chat() {
    this.service ??= this.ports.chat(() => this.selected());
    return this.service;
  }
  invalidateModels() {
    this.service?.invalidateModels();
  }
  private async change<T>(action: () => Promise<T>) {
    if (this.mutation) throw Error('服务器操作正在进行。');
    this.lifetime.signal.throwIfAborted();
    this.mutation = true;
    try {
      return await action();
    } finally {
      this.mutation = false;
    }
  }
  private async verify(access: ServerAccess, signal: AbortSignal) {
    const { config } = access;
    if (config.kind === 'model') {
      const models = await this.ports.models(access, signal);
      if (!models.length) throw Error('自建服务器未返回可用模型，请填写模型名称。');
      return;
    }
    if (!supportedSpeechServerProtocols.includes(config.protocol!)) throw Error('服务器配置无效。');
    await this.ports.verifySpeech(speechAccess(access), signal);
  }
  configure(
    kind: SelfHostedServerKind,
    draft: () => unknown,
    prompt: (signal: AbortSignal) => Promise<string | null>,
    check: () => void,
    ownerSignal: AbortSignal,
  ) {
    return this.change(async () => {
      const scope = this.ports.captureOperations?.();
      const target = serverConfigurationTarget(kind);
      const signal = AbortSignal.any([this.lifetime.signal, ownerSignal]);
      const token = await prompt(signal);
      signal.throwIfAborted();
      if (token === null) return false;
      if (!/^[!-~]{0,4096}$/.test(token)) return { inputError: '访问令牌格式无效。' };
      let input;
      try {
        input = parseSelfHostedServerInput(draft());
      } catch (error) {
        return { inputError: publicFailure(error).message };
      }
      if (input.kind !== kind) return { inputError: '服务器配置无效。' };
      const config = { ...input, id: input.id ?? 'pending' };
      let verifiedToken: string;
      try {
        verifiedToken = await this.store.tokenForVerification(input, token);
      } catch (error) {
        if (error instanceof ServerEditError) return { inputError: error.message };
        return recordFailure(error);
      }
      signal.throwIfAborted();
      check();
      try {
        await observeConfiguration(scope, target, 'validate',
          () => this.verify({ config, token: verifiedToken }, AbortSignal.any([signal, AbortSignal.timeout(30000)])), signal);
      } catch (error) {
        signal.throwIfAborted();
        return { inputError: publicFailure(error).message };
      }
      signal.throwIfAborted();
      check();
      const id = await observeConfiguration(scope, target, input.id ? 'edit' : 'add',
        () => this.store.save(input, input.id && !token ? null : token, signal).catch(recordFailure), signal);
      if (input.kind === 'model') {
        ++this.selectionEpoch;
        this.endpoints.set(id, input.url);
        if (id === this.selectedId) this.invalidateModels();
      }
      return true;
    });
  }
  clearToken(id: string, check: (kind: SelfHostedServerKind) => void) {
    return this.change(async () => {
      const scope = this.ports.captureOperations?.();
      const saved = (await this.store.list().catch(recordFailure)).servers.find((server) => server.id === id);
      this.lifetime.signal.throwIfAborted();
      if (!saved) throw Error('该服务器已被移除，请刷新后重试。');
      const { hasToken: _, ...input } = saved;
      check(input.kind);
      await observeConfiguration(scope, serverConfigurationTarget(input.kind), 'clear_token',
        () => this.store.save(input, '', this.lifetime.signal).catch(recordFailure), this.lifetime.signal);
      if (input.kind === 'model' && id === this.selectedId) this.invalidateModels();
    });
  }
  remove(id: string, kind?: SelfHostedServerKind) {
    return this.change(async () => {
      const remove = () => this.store.remove(id).catch(recordFailure);
      if (kind) await observeConfiguration(this.ports.captureOperations?.(), serverConfigurationTarget(kind), 'remove', remove, this.lifetime.signal);
      else await remove();
      ++this.selectionEpoch;
      this.endpoints.delete(id);
      if (this.selectedId === id) {
        this.selectedId = null;
        this.invalidateModels();
      }
    });
  }
  select(id: string) {
    return this.change(async () => {
      await observeConfiguration(this.selectedId === id ? undefined : this.ports.captureOperations?.(), 'ai_server', 'select',
        () => this.store.select(id).catch(recordFailure), this.lifetime.signal);
      ++this.selectionEpoch;
      if (this.selectedId !== id) {
        this.selectedId = id;
        this.invalidateModels();
      }
    });
  }
  async status(id: string) {
    const access = await this.store.read(id).catch(recordFailure);
    if (!access) throw Error('该服务器已被移除，请刷新后重试。');
    return this.service?.takeDiscovery?.(access) ?? this.ports.probe(access, this.lifetime.signal);
  }
  /** Credentials for the speech process of one interview; never published in status. */
  async speech(id: string): Promise<SpeechServerAccess> {
    const access = await this.store.read(id).catch(recordFailure);
    if (!access || access.config.kind !== 'speech') throw Error('所选语音服务器已被移除，请在设置中重新选择。');
    return speechAccess(access);
  }
  dispose() {
    this.lifetime.abort();
    this.invalidateModels();
    return this.store.dispose();
  }
}
