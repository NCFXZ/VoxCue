import type { ApiKeyField } from './presentation';

/** Cloud speech recognition services. Keys stay in the main process. */
export const speechApiProviders = {
  openai: {
    name: 'OpenAI API',
    recipient: 'OpenAI',
    protocol: 'openai',
    url: 'wss://api.openai.com/v1/realtime?intent=transcription',
    models: [
      { id: 'gpt-live-transcribe', label: 'gpt-live-transcribe' },
    ],
  },
  aliyun: {
    name: '阿里云百炼',
    recipient: '阿里云',
    protocol: 'dashscope',
    url: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
    models: [
      { id: 'fun-asr-realtime', label: 'fun-asr-realtime' },
      { id: 'paraformer-realtime-v2', label: 'paraformer-realtime-v2' },
    ],
  },
  volcengine: {
    name: '火山引擎',
    recipient: '火山引擎',
    protocol: 'volcengine',
    url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel_async',
    // The model is chosen by the resource id of the streaming endpoint.
    models: [
      { id: 'volc.seedasr.sauc.duration', label: '豆包语音识别 2.0' },
      { id: 'volc.bigasr.sauc.duration', label: '豆包语音识别 1.0' },
    ],
  },
} as const;
export type SpeechApiProvider = keyof typeof speechApiProviders;
export const speechApiProviderIds = Object.keys(speechApiProviders) as SpeechApiProvider[];
export const speechApiRegions = [
  { value: 'beijing', label: '北京' },
  { value: 'singapore', label: '新加坡' },
] as const;
export type SpeechApiRegion = (typeof speechApiRegions)[number]['value'];
export const speechApiCredentialIds = [...speechApiProviderIds, 'aliyun-singapore'] as const;
export type SpeechApiCredentialId = (typeof speechApiCredentialIds)[number];
const singapore = {
  ...speechApiProviders.aliyun,
  url: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
  models: [speechApiProviders.aliyun.models[0]],
} as const;
export function isSpeechApiProvider(value: unknown): value is SpeechApiProvider {
  return typeof value === 'string' && Object.hasOwn(speechApiProviders, value);
}
export function isSpeechApiRegion(value: unknown): value is SpeechApiRegion {
  return value === 'beijing' || value === 'singapore';
}
/** Only a missing Ali region means Beijing; unknown or unrelated regions fail closed. */
export function resolveSpeechApiRegion(provider: SpeechApiProvider, region: unknown = undefined): SpeechApiRegion | undefined {
  if (provider !== 'aliyun') {
    if (region !== undefined) throw Error('Invalid speech API region');
    return undefined;
  }
  if (region === undefined) return 'beijing';
  if (!isSpeechApiRegion(region)) throw Error('Invalid speech API region');
  return region;
}
export function speechApiTarget(provider: SpeechApiProvider, region?: SpeechApiRegion) {
  const selected = resolveSpeechApiRegion(provider, region);
  return provider === 'aliyun' && selected === 'singapore' ? singapore : speechApiProviders[provider];
}
export const speechApiModels = (provider: SpeechApiProvider, region?: SpeechApiRegion) => speechApiTarget(provider, region).models;
export function isSpeechApiModel(provider: SpeechApiProvider, model: unknown, region?: SpeechApiRegion) {
  return speechApiModels(provider, region).some((item) => item.id === model);
}
export const defaultSpeechApiModel = (provider: SpeechApiProvider, region?: SpeechApiRegion) => speechApiModels(provider, region)[0].id;
/** Keep known saved OpenAI choices on their service when moving to live transcription. */
export function normalizeSpeechApiModel(provider: SpeechApiProvider, model: unknown, region?: SpeechApiRegion): string | undefined {
  if (provider === 'openai' && (model === 'gpt-transcribe' || model === 'gpt-4o-mini-transcribe'))
    return defaultSpeechApiModel(provider, region);
  return isSpeechApiModel(provider, model, region) ? model as string : undefined;
}
export function speechApiModelLabel(provider: SpeechApiProvider, model: string | undefined, region?: SpeechApiRegion) {
  return speechApiModels(provider, region).find((item) => item.id === model)?.label ?? defaultSpeechApiModel(provider, region);
}

export interface SpeechApiUsage { requests: number; audioMs: number; updatedAt?: number }
export interface SpeechApiKeys {
  /** Providers with a saved key; Ali refers only to the requested region. */
  list(region?: SpeechApiRegion): Promise<SpeechApiProvider[]>;
  configure(
    provider: SpeechApiProvider,
    requestId: string,
    field: ApiKeyField,
    region?: SpeechApiRegion,
  ): Promise<boolean | { inputError: string }>;
  remove(provider: SpeechApiProvider, region?: SpeechApiRegion): Promise<void>;
  open(provider: SpeechApiProvider, destination: 'keys' | 'billing', region?: SpeechApiRegion): Promise<void>;
  usage(provider: SpeechApiProvider, region?: SpeechApiRegion): Promise<SpeechApiUsage>;
}
