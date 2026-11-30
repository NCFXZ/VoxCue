import type { SpeechServerAccess } from '../contracts/speech';
import {
  normalizeSpeechApiModel,
  resolveSpeechApiRegion,
  speechApiProviderIds,
  speechApiModels,
  speechApiTarget,
  type SpeechApiCredentialId,
  type SpeechApiProvider,
  type SpeechApiRegion,
} from '../contracts/speechApi';
import { publicFailure } from '../backend/chat/errors';
import type { ApiCredentialStore } from '../backend/api/credentials';
import { speechConfigurationTarget, type CaptureOperations } from '../contracts/telemetryOperations';
import { observeConfiguration } from './configurationMetrics';

function recordFailure(error: unknown): never {
  if (error instanceof Error && 'path' in error) throw Error('无法访问本机语音 API 密钥记录。');
  throw error;
}
const credentialId = (provider: SpeechApiProvider, region?: SpeechApiRegion): SpeechApiCredentialId =>
  resolveSpeechApiRegion(provider, region) === 'singapore' ? 'aliyun-singapore' : provider;
const accessFor = (provider: SpeechApiProvider, key: string, model: string, region?: SpeechApiRegion): SpeechServerAccess => {
  const { protocol, url, name } = speechApiTarget(provider, region);
  return { protocol, url, token: key, model, name };
};

/** One instance per VoxCue profile. Only verified keys reach the store. */
export class ProfileSpeechApiKeys {
  private readonly lifetime = new AbortController();
  private mutation?: SpeechApiProvider;
  constructor(
    private store: Pick<ApiCredentialStore<SpeechApiCredentialId>, 'list' | 'read' | 'save' | 'remove' | 'dispose'>,
    private ports: { verify(access: SpeechServerAccess, signal: AbortSignal): Promise<void>; captureOperations?: CaptureOperations },
  ) {}

  async list(region?: SpeechApiRegion) {
    const selected = resolveSpeechApiRegion('aliyun', region);
    const saved = await this.store.list().catch(recordFailure);
    return speechApiProviderIds.filter(provider => saved.some(entry =>
      entry.provider === credentialId(provider, provider === 'aliyun' ? selected : undefined)));
  }
  private async change<T>(provider: SpeechApiProvider, action: () => Promise<T>) {
    if (this.mutation) throw Error('语音 API 密钥操作正在进行。');
    this.lifetime.signal.throwIfAborted();
    this.mutation = provider;
    try {
      return await action();
    } finally {
      this.mutation = undefined;
    }
  }
  configure(
    provider: SpeechApiProvider,
    prompt: (signal: AbortSignal) => Promise<string | null>,
    check: () => void,
    ownerSignal: AbortSignal,
    region?: SpeechApiRegion,
  ) {
    const id = credentialId(provider, region);
    return this.change(provider, async () => {
      const scope = this.ports.captureOperations?.();
      const target = speechConfigurationTarget(provider);
      const signal = AbortSignal.any([this.lifetime.signal, ownerSignal]);
      const key = await prompt(signal);
      signal.throwIfAborted();
      if (key === null) return false;
      if (!/^[\x21-\x7e]{1,4096}$/.test(key)) return { inputError: 'API 密钥格式无效。' };
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
        let verified = false;
        let failure: unknown;
        // A key can be enabled for only one supported model. Stay within this region
        // and one verification deadline without changing the user's recognition choice.
        for (const model of speechApiModels(provider, region)) {
          try {
            await this.ports.verify(accessFor(provider, key, model.id, region), deadline);
            verified = true;
            break;
          } catch (error) {
            failure ??= error;
            deadline.throwIfAborted();
          }
        }
        if (!verified) throw failure;
        scope?.record({ type: 'service_configuration', target, action: 'validate', outcome: 'success' });
      } catch (error) {
        scope?.record({ type: 'service_configuration', target, action: 'validate', outcome: signal.aborted ? 'cancelled' : 'failure' });
        signal.throwIfAborted();
        return { inputError: publicFailure(error).message };
      }
      signal.throwIfAborted();
      check();
      await observeConfiguration(scope, target, 'configure', () => this.store.save(id, { key }, signal).catch(recordFailure), signal);
      return true;
    });
  }
  remove(provider: SpeechApiProvider, region?: SpeechApiRegion) {
    const id = credentialId(provider, region);
    return this.change(provider, () => observeConfiguration(this.ports.captureOperations?.(), speechConfigurationTarget(provider),
      'remove', () => this.store.remove(id).catch(recordFailure), this.lifetime.signal));
  }
  /** Credentials for the speech process of one interview; never published in status. */
  async access(provider: SpeechApiProvider, model: string, region?: SpeechApiRegion) {
    const id = credentialId(provider, region);
    const selected = normalizeSpeechApiModel(provider, model, region);
    if (!selected) throw Error('所选语音模型不可用，请在设置中重新选择。');
    const credential = await this.store.read(id).catch(recordFailure);
    if (!credential) throw Error('请先在设置中添加语音服务的 API 密钥。');
    return accessFor(provider, credential.key, selected, region);
  }
  dispose() {
    this.lifetime.abort();
    return this.store.dispose();
  }
}
