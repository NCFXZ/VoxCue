import { reasoningEfforts, type ReasoningEffort, type TokenUsage } from './chat';
import { isSpeechRecognitionSource, type SpeechRecognitionSource } from './telemetrySpeech';
import { telemetryUuid } from './telemetry';

// Exact public identifiers only. Provider catalogs may contain fine-tunes, aliases or organization names.
const openai = [
  'gpt-4o', 'gpt-4o-mini', 'gpt-4o-2024-05-13', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14', 'gpt-4.1-nano',
  'o1', 'o3', 'o3-mini', 'o4-mini',
  'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-pro', 'gpt-5.1', 'gpt-5.2', 'gpt-5.2-pro',
  'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.4-pro', 'gpt-5.4-pro-2026-03-05', 'gpt-5.5', 'gpt-5.5-pro',
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra',
  'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.2-sol-2026-11-17', 'gpt-6.2-astra',
];
const gemini = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen'];
const publicModels = {
  chatgpt: openai,
  openai,
  copilot: ['auto', ...openai, ...gemini, 'claude-sonnet-4.5', 'claude-opus-4.5', 'claude-sonnet-4.6', 'claude-opus-4.6'],
  gemini,
  deepseek: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-flash', 'deepseek-v4-pro'],
  kimi: ['kimi-k2.5', 'kimi-k2.6', 'kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
  'self-hosted': [] as string[],
};
type AiProvider = keyof typeof publicModels;
export const isAiUsageProvider = (provider: unknown): provider is AiProvider =>
  typeof provider === 'string' && Object.hasOwn(publicModels, provider);
export function aiUsageRoute(provider: AiProvider, modelId: string) {
  const connection = provider === 'self-hosted' ? 'self_hosted' : provider === 'chatgpt' || provider === 'copilot' ? 'account' : 'api';
  return { provider, connection, model: publicModels[provider].includes(modelId) ? modelId : 'other' } as const;
}
/** Actual call routes reported by the Copilot SDK for one logical user request. */
export type CopilotCallRoute = { model: string; effort: ReasoningEffort | 'unknown' };
export const copilotCallLimit = 1024;
export const copilotCallGroupLimit = 64;
export function copilotCallRoute(model: unknown, effort: unknown, privateEndpoint = false): CopilotCallRoute {
  return {
    model: privateEndpoint ? 'other' : typeof model !== 'string' || !model || model === 'auto' ? 'unknown' :
      publicModels.copilot.includes(model) ? model : 'other',
    effort: reasoningEfforts.find(value => value === effort) ?? 'unknown',
  };
}
export type CopilotCallGroup = CopilotCallRoute & { count: number; failedCount: number; tokenCount: number } & Partial<TokenUsage>;
export interface CopilotCallUsageDetail {
  type: 'copilot_call_usage';
  requestId: string;
  calls: CopilotCallGroup[];
  /** At least one call, token sample or group could not be represented within the limits. */
  truncated?: true;
}
export function isCopilotCallUsageDetail(value: unknown): value is CopilotCallUsageDetail {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(k => !['type', 'requestId', 'calls', 'truncated'].includes(k))) return false;
  const data = value as CopilotCallUsageDetail;
  if (data.type !== 'copilot_call_usage' || !telemetryUuid(data.requestId) || (data.truncated !== undefined && data.truncated !== true) ||
      !Array.isArray(data.calls) || data.calls.length > copilotCallGroupLimit) return false;
  const seen = new Set<string>();
  let calls = 0;
  for (const row of data.calls) {
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).some(k => !['model','effort','count','failedCount','tokenCount','inputTokens','outputTokens','totalTokens'].includes(k)) ||
        !(row.model === 'unknown' || row.model === 'other' || (row.model !== 'auto' && publicModels.copilot.includes(row.model))) ||
        !(row.effort === 'unknown' || reasoningEfforts.includes(row.effort)) ||
        !count(row.count) || row.count < 1 || !count(row.failedCount) || row.failedCount > row.count ||
        !count(row.tokenCount) || row.tokenCount > row.count) return false;
    if (row.tokenCount ? !count(row.inputTokens) || !count(row.outputTokens) || !count(row.totalTokens) ||
          row.inputTokens + row.outputTokens !== row.totalTokens
        : row.inputTokens !== undefined || row.outputTokens !== undefined || row.totalTokens !== undefined) return false;
    const key = row.model + ':' + row.effort;
    if (seen.has(key)) return false;
    seen.add(key);
    calls += row.count;
  }
  return calls <= copilotCallLimit;
}
const errors = ['authentication', 'permission', 'rate_limit', 'model_unavailable', 'invalid_request',
  'network', 'timeout', 'service', 'empty_response', 'content_filter', 'context_limit', 'other'] as const;
export type AiErrorCategory = (typeof errors)[number];
export function aiErrorCategory(failure?: { code?: string; status?: number }): AiErrorCategory {
  const { status, code } = failure ?? {};
  if (status === 401 || code === 'API_KEY_INVALID') return 'authentication';
  if (status === 403) return 'permission';
  if (status === 429) return 'rate_limit';
  if (status === 404 || code === 'model_not_found') return 'model_unavailable';
  if (status === 408 || status === 504 || ['request_timeout', 'response_headers_timeout', 'response_idle_timeout'].includes(code ?? '')) return 'timeout';
  if (code === 'network_error' || code === 'connection_closed') return 'network';
  if (code === 'empty_response') return 'empty_response';
  if (code === 'content_filter' || code === 'safety') return 'content_filter';
  if (code === 'length' || code === 'model_context_window_exceeded' || code === 'copilot_context_limit') return 'context_limit';
  if (status !== undefined && status >= 500 && status <= 599) return 'service';
  if (status !== undefined && status >= 400 && status < 500) return 'invalid_request';
  return 'other';
}
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export function usageTokenCounts(usage?: TokenUsage | null): TokenUsage | undefined {
  if (usage && count(usage.inputTokens) && count(usage.outputTokens) && count(usage.totalTokens))
    return { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens };
}
export type AiRequestDetail = ReturnType<typeof aiUsageRoute> & Partial<TokenUsage> & {
  type: 'ai_service_usage';
  requestId: string;
  interviewId?: string;
  context: 'chat' | 'interview';
  trigger: 'manual' | 'speech_auto' | 'unknown';
  speech?: SpeechRecognitionSource;
  effort: ReasoningEffort | 'auto';
  outcome: 'success' | 'failure' | 'cancelled';
  errorCategory?: AiErrorCategory;
  elapsedMs: number;
  firstAnswerMs?: number;
  speechFinalToFirstAnswerMs?: number;
  speechEndToFirstAnswerMs?: number;
};
const fields = ['type', 'requestId', 'interviewId', 'context', 'trigger', 'connection', 'provider', 'model',
  'effort', 'outcome', 'errorCategory', 'elapsedMs', 'firstAnswerMs', 'speech', 'speechFinalToFirstAnswerMs',
  'speechEndToFirstAnswerMs', 'inputTokens', 'outputTokens', 'totalTokens'];
export function isAiRequestDetail(value: unknown): value is AiRequestDetail {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) return false;
  const d = value as AiRequestDetail;
  if (d.type !== 'ai_service_usage' || !telemetryUuid(d.requestId) || !isAiUsageProvider(d.provider) ||
      (d.model !== 'other' && !publicModels[d.provider].includes(d.model)) ||
      d.connection !== aiUsageRoute(d.provider, d.model).connection ||
      (d.effort !== 'auto' && !reasoningEfforts.includes(d.effort)) ||
      !['success', 'failure', 'cancelled'].includes(d.outcome) ||
      (d.outcome === 'failure' ? !errors.includes(d.errorCategory!) : d.errorCategory !== undefined) ||
      !count(d.elapsedMs) || (d.firstAnswerMs !== undefined && (!count(d.firstAnswerMs) || d.firstAnswerMs > d.elapsedMs)))
    return false;
  if (d.context === 'chat') {
    if (d.interviewId !== undefined || d.trigger !== 'manual' || d.speech !== undefined) return false;
  } else if (d.context !== 'interview' || (d.interviewId !== undefined && !telemetryUuid(d.interviewId)) ||
      !['manual', 'speech_auto', 'unknown'].includes(d.trigger) || (d.speech !== undefined && !isSpeechRecognitionSource(d.speech))) return false;
  if (d.speechFinalToFirstAnswerMs !== undefined && (d.trigger !== 'speech_auto' || !telemetryUuid(d.interviewId) ||
      !count(d.speechFinalToFirstAnswerMs) || d.firstAnswerMs === undefined || d.speechFinalToFirstAnswerMs < d.firstAnswerMs)) return false;
  if (d.speechEndToFirstAnswerMs !== undefined && (!count(d.speechEndToFirstAnswerMs) ||
      d.speechFinalToFirstAnswerMs === undefined || d.speechEndToFirstAnswerMs < d.speechFinalToFirstAnswerMs)) return false;
  return d.inputTokens === undefined && d.outputTokens === undefined && d.totalTokens === undefined ||
    count(d.inputTokens) && count(d.outputTokens) && count(d.totalTokens);
}
