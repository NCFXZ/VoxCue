import type { AIService } from './auth';
import type { ComponentId } from './components';
import type { InterviewConfiguration } from './speech';
import type { SpeechApiProvider } from './speechApi';

const languages = {
  简体中文: 'zh-Hans',
  繁體中文: 'zh-Hant',
  English: 'en',
  日本語: 'ja',
  한국어: 'ko',
  Deutsch: 'de',
  Français: 'fr',
  Español: 'es',
  Português: 'pt',
  Русский: 'ru',
} as const;
const speechTargets = [
  'speech_openai',
  'speech_aliyun',
  'speech_volcengine',
  'speech_server',
] as const;
const targets = [
  'ai_chatgpt',
  'ai_copilot',
  'ai_openai',
  'ai_deepseek',
  'ai_kimi',
  'ai_gemini',
  'ai_server',
  ...speechTargets,
] as const;
const outcomes = ['success', 'failure', 'cancelled'] as const;
const methods = ['cached', 'delta', 'full', 'full_fallback', 'unknown'] as const;
export type UpdateDownloadMethod = (typeof methods)[number];
export type ConfigurationTarget = (typeof targets)[number];
export type ConfigurationAction =
  | 'configure'
  | 'add'
  | 'edit'
  | 'validate'
  | 'enable'
  | 'disable'
  | 'select'
  | 'remove'
  | 'clear_token';
export type OperationOutcome = (typeof outcomes)[number];
export const aiConfigurationTarget = (service: AIService): ConfigurationTarget =>
  service === 'self-hosted' ? 'ai_server' : `ai_${service}`;
export const speechConfigurationTarget = (
  provider: SpeechApiProvider,
): (typeof speechTargets)[number] => `speech_${provider}`;
export const serverConfigurationTarget = (kind: 'model' | 'speech'): ConfigurationTarget =>
  kind === 'model' ? 'ai_server' : 'speech_server';
type InterviewContext = {
  type: 'interview_context';
  interviewId: string;
  inputMode: 'remote' | 'transcription';
  audioSources: 'none' | 'microphone' | 'system' | 'both';
  autoAnswer: boolean;
  autoRecord: boolean;
  knowledgeBase: boolean;
  language: (typeof languages)[keyof typeof languages] | 'other';
};
export type TelemetryOperationData =
  | InterviewContext
  | {
      type: 'service_configuration';
      target: ConfigurationTarget;
      action: ConfigurationAction;
      outcome: OperationOutcome;
    }
  | {
      type: 'component_operation';
      component: ComponentId;
      action: 'download' | 'remove';
      outcome: OperationOutcome;
    }
  | { type: 'update_operation'; action: 'check'; outcome: OperationOutcome }
  | { type: 'update_operation'; action: 'install'; outcome: 'handed_off' | 'failure' | 'cancelled' }
  | {
      type: 'update_operation';
      action: 'download';
      outcome: OperationOutcome;
      method: UpdateDownloadMethod;
    };
export type UpdateCheckSource = 'network' | 'cache' | 'unknown';
export type UpdateDelivery =
  | { type: 'update_delivery'; stage: 'check'; result: 'available'; source: UpdateCheckSource; targetVersion: string }
  | { type: 'update_delivery'; stage: 'check'; result: 'up_to_date' | 'failure' | 'cancelled'; source: UpdateCheckSource }
  | { type: 'update_delivery'; stage: 'download'; result: OperationOutcome; targetVersion: string; method: UpdateDownloadMethod }
  | { type: 'update_delivery'; stage: 'install'; result: 'handed_off' | 'failure' | 'cancelled'; targetVersion: string };

const stableReleaseNumber = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
export function updateTargetVersion(value: string | null) {
  const version = value?.split('+', 1)[0];
  return version && version.length <= 64 && stableReleaseNumber.test(version) ? version : undefined;
}
export function isUpdateDelivery(value: unknown): value is UpdateDelivery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.type !== 'update_delivery') return false;
  const target = typeof v.targetVersion === 'string' && updateTargetVersion(v.targetVersion) === v.targetVersion;
  const only = (...keys: string[]) => Object.keys(v).every(k => ['type', 'stage', 'result', ...keys].includes(k));
  if (v.stage === 'check' && member(['network', 'cache', 'unknown'], v.source))
    return v.result === 'available' ? target && only('source', 'targetVersion') :
      member(['up_to_date', 'cancelled', 'failure'], v.result) && only('source');
  if (!target) return false;
  if (v.stage === 'download') return member(outcomes, v.result) && member(methods, v.method) && only('method', 'targetVersion');
  return v.stage === 'install' && member(['handed_off', 'failure', 'cancelled'], v.result) && only('targetVersion');
}
export type OperationRecorder = {
  record(data: TelemetryOperationData | UpdateDelivery): void;
};
export type CaptureOperations = () => OperationRecorder | undefined;

export function interviewContextDetail(
  config: InterviewConfiguration,
  interviewId: string,
): InterviewContext {
  const language = config.profile?.language || '简体中文';
  const mic = config.options.sources.includes('microphone');
  const system = config.options.sources.includes('system');
  return {
    type: 'interview_context',
    interviewId,
    inputMode: config.inputMode ?? 'remote',
    audioSources: mic && system ? 'both' : mic ? 'microphone' : system ? 'system' : 'none',
    language: Object.hasOwn(languages, language)
      ? languages[language as keyof typeof languages]
      : 'other',
    autoAnswer: config.autoAnswer,
    autoRecord: config.autoRecord === true,
    knowledgeBase: !!config.knowledgeBaseId,
  };
}
const member = (values: readonly string[], value: unknown) =>
  typeof value === 'string' && values.includes(value);
function validConfigurationAction(target: unknown, action: unknown) {
  if (!member(targets, target)) return false;
  if (action === 'enable' || action === 'disable') return true;
  if (target === 'ai_chatgpt' || target === 'ai_copilot') return false;
  if (action === 'validate' || action === 'remove') return true;
  const server = target === 'ai_server' || target === 'speech_server';
  if (action === 'select') return server || target === 'speech_aliyun';
  return server ? member(['add', 'edit', 'clear_token'], action) : action === 'configure';
}
export type SpeechSelectionSignal = {
  type: 'speech_service_selection';
  target: (typeof speechTargets)[number];
  action: 'enable' | 'disable' | 'select';
};
export function validSpeechSelectionSignal(
  value: Record<string, unknown>,
): value is Record<string, unknown> & SpeechSelectionSignal {
  return (
    value.type === 'speech_service_selection' &&
    Object.keys(value).length === 3 &&
    ['type', 'target', 'action'].every((field) => Object.hasOwn(value, field)) &&
    member(speechTargets, value.target) &&
    member(['enable', 'disable', 'select'], value.action) &&
    validConfigurationAction(value.target, value.action)
  );
}
export function validTelemetryOperationData(value: unknown): value is TelemetryOperationData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const exact = (...fields: string[]) =>
    Object.keys(v).length === fields.length + 1 &&
    ['type', ...fields].every((field) => Object.hasOwn(v, field));
  switch (v.type) {
    case 'interview_context':
      return (
        exact(
          'interviewId',
          'inputMode',
          'audioSources',
          'autoAnswer',
          'autoRecord',
          'knowledgeBase',
          'language',
        ) &&
        typeof v.interviewId === 'string' &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.interviewId) &&
        member(['remote', 'transcription'], v.inputMode) &&
        member(['none', 'microphone', 'system', 'both'], v.audioSources) &&
        [v.autoAnswer, v.autoRecord, v.knowledgeBase].every((flag) => typeof flag === 'boolean') &&
        member([...Object.values(languages), 'other'], v.language)
      );
    case 'service_configuration':
      return (
        exact('target', 'action', 'outcome') &&
        validConfigurationAction(v.target, v.action) &&
        member(outcomes, v.outcome)
      );
    case 'component_operation':
      return (
        exact('component', 'action', 'outcome') &&
        member(['speech', 'qwen', 'rag'], v.component) &&
        member(['download', 'remove'], v.action) &&
        member(outcomes, v.outcome)
      );
    case 'update_operation':
      if (v.action === 'download')
        return (
          exact('action', 'outcome', 'method') &&
          member(methods, v.method) &&
          member(outcomes, v.outcome)
        );
      return (
        exact('action', 'outcome') &&
        ((v.action === 'check' && member(outcomes, v.outcome)) ||
          (v.action === 'install' && member(['handed_off', 'failure', 'cancelled'], v.outcome)))
      );
    default:
      return false;
  }
}
