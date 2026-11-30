import type {
  RemoteSpeechFailure,
  SpeechOptions,
  SpeechServerAccess,
  SpeechStatus,
} from './speech';
import {
  isSpeechApiModel,
  isSpeechApiProvider,
  isSpeechApiRegion,
  normalizeSpeechApiModel,
  type SpeechApiProvider,
  type SpeechApiRegion,
} from './speechApi';
import { telemetryTimestamp, telemetryUuid } from './telemetry';

export interface SpeechRecognitionSource {
  source: 'local' | 'self_hosted' | SpeechApiProvider | 'unknown';
  model?: string;
  region?: SpeechApiRegion;
  device?: 'cpu' | 'cuda' | 'metal';
  protocol?: 'sentence' | 'funasr';
}
type Selection = Pick<
  SpeechOptions,
  'speechModel' | 'speechProvider' | 'speechApiModel' | 'speechApiRegion' | 'inferenceDevice'
>;
export function speechRecognitionSource(
  options: Selection,
  server?: Pick<SpeechServerAccess, 'model' | 'protocol'>,
): SpeechRecognitionSource {
  switch (options.speechModel) {
    case 'server':
      return {
        source: 'self_hosted',
        ...(server?.protocol === 'funasr' || server?.protocol === 'sentence'
          ? { protocol: server.protocol }
          : {}),
      };
    case 'api': {
      const source = options.speechProvider;
      if (!isSpeechApiProvider(source)) return { source: 'unknown' };
      const region = source === 'aliyun' ? (options.speechApiRegion ?? 'beijing') : undefined;
      if (region !== undefined && !isSpeechApiRegion(region)) return { source: 'unknown' };
      const model = normalizeSpeechApiModel(
        source,
        server?.model ?? options.speechApiModel,
        region,
      );
      return { source, ...(model ? { model } : {}), ...(region ? { region } : {}) };
    }
    case 'qwen': {
      const device = options.inferenceDevice ?? 'cuda';
      return device === 'cpu' || device === 'cuda' || device === 'metal'
        ? { source: 'local', model: 'qwen', device }
        : { source: 'unknown' };
    }
    case 'paraformer':
    case undefined:
      return { source: 'local', model: 'paraformer', device: 'cpu' };
    default:
      return { source: 'unknown' };
  }
}

export const speechFinalLatencyLimits = [250, 500, 1000, 2000, 5000, 10000] as const;
export const speechFailureKinds = [
  'auth',
  'rate_limit',
  'timeout',
  'network',
  'disconnect',
  'response',
  'provider',
] as const;
export interface SpeechRecognitionRun {
  type: 'speech_recognition';
  interviewId: string;
  segmentId: string;
  startedAt: number;
  recognition: SpeechRecognitionSource;
  trigger: 'start' | 'reconnect' | 'switch';
  outcome: 'success' | 'failure' | 'cancelled';
  endedBy: 'stop' | 'pause' | 'switch' | 'error' | 'release' | 'cancel';
  failureSource?: NonNullable<SpeechStatus['failureSource']>;
  elapsedMs: number;
  startupMs?: number;
  firstFinalMs?: number;
  /** Noncumulative counts, plus an open-ended last bucket. */
  endToFinalBuckets: number[];
  endToFinalUnknown: number;
  failures: Partial<Record<RemoteSpeechFailure, number>>;
  /** Sum of acknowledged input audio across enabled sources, including silence. */
  audioMs: number;
  finalSegments: number;
  failedSegments: number;
  gaps: number;
  automaticReconnects: number;
}
export interface SpeechApiTransfer {
  type: 'speech_api_transfer';
  interviewId: string;
  segmentId: string;
  recognition: SpeechRecognitionSource;
  requests: number;
  sentAudioMs: number;
}
export type SpeechRecognitionDetail = SpeechRecognitionRun | SpeechApiTransfer;
export type SpeechMeasurementExtension =
  | (Omit<SpeechRecognitionRun, 'type' | 'outcome' | 'endedBy'> & {
      type: 'speech_recognition_checkpoint';
      sequence: number;
      phase: 'starting' | 'running' | 'error';
    })
  | (Omit<SpeechApiTransfer, 'type'> & {
      type: 'speech_api_transfer_slice';
      minuteAt: number;
      sequence: number;
    });
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: Record<string, unknown>, names: string[]) =>
  Object.keys(v).every((k) => names.includes(k));
const count = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export function isSpeechRecognitionSource(v: unknown): v is SpeechRecognitionSource {
  if (!object(v)) return false;
  if (v.source === 'unknown') return only(v, ['source']);
  if (v.source === 'local')
    return (
      only(v, ['source', 'model', 'device']) &&
      ((v.model === 'paraformer' && v.device === 'cpu') ||
        (v.model === 'qwen' && ['cpu', 'cuda', 'metal'].some((device) => v.device === device)))
    );
  if (v.source === 'self_hosted')
    return (
      only(v, ['source', 'protocol']) &&
      (v.protocol === undefined || v.protocol === 'sentence' || v.protocol === 'funasr')
    );
  if (!isSpeechApiProvider(v.source) || !only(v, ['source', 'model', 'region'])) return false;
  if (v.source === 'aliyun' ? !isSpeechApiRegion(v.region) : v.region !== undefined) return false;
  return (
    v.model === undefined ||
    isSpeechApiModel(v.source, v.model, v.region as SpeechApiRegion | undefined)
  );
}
export function isSpeechRecognitionDetail(v: unknown): v is SpeechRecognitionDetail {
  if (
    !object(v) ||
    !telemetryUuid(v.interviewId) ||
    !telemetryUuid(v.segmentId) ||
    !isSpeechRecognitionSource(v.recognition)
  )
    return false;
  if (v.type === 'speech_api_transfer')
    return (
      only(v, ['type', 'interviewId', 'segmentId', 'recognition', 'requests', 'sentAudioMs']) &&
      isSpeechApiProvider(v.recognition.source) &&
      count(v.requests) &&
      v.requests > 0 &&
      count(v.sentAudioMs)
    );
  return (
    v.type === 'speech_recognition' &&
    only(v, [
      'type',
      'interviewId',
      'segmentId',
      'startedAt',
      'recognition',
      'trigger',
      'outcome',
      'endedBy',
      'failureSource',
      'elapsedMs',
      'startupMs',
      'firstFinalMs',
      'audioMs',
      'finalSegments',
      'failedSegments',
      'gaps',
      'automaticReconnects',
      'endToFinalBuckets',
      'endToFinalUnknown',
      'failures',
    ]) &&
    telemetryTimestamp(v.startedAt) &&
    Array.isArray(v.endToFinalBuckets) &&
    v.endToFinalBuckets.length === speechFinalLatencyLimits.length + 1 &&
    v.endToFinalBuckets.every(count) &&
    count(v.endToFinalUnknown) &&
    v.endToFinalBuckets.reduce((sum, n) => sum + n, v.endToFinalUnknown) === v.finalSegments &&
    object(v.failures) &&
    only(v.failures, [...speechFailureKinds]) &&
    Object.values(v.failures).every(count) &&
    Object.values(v.failures).reduce<number>((sum, n) => sum + Number(n), 0) === v.failedSegments &&
    ['start', 'switch', 'reconnect'].some((value) => value === v.trigger) &&
    ['success', 'failure', 'cancelled'].some((value) => value === v.outcome) &&
    ['stop', 'pause', 'switch', 'error', 'release', 'cancel'].some(
      (value) => value === v.endedBy,
    ) &&
    (v.failureSource === undefined ||
      ['system', 'microphone', 'model', 'service'].some((value) => value === v.failureSource)) &&
    [v.audioMs, v.finalSegments, v.failedSegments, v.gaps, v.automaticReconnects].every(count) &&
    count(v.elapsedMs) &&
    (v.startupMs === undefined || (count(v.startupMs) && v.startupMs <= v.elapsedMs)) &&
    (v.firstFinalMs === undefined || (count(v.firstFinalMs) && v.firstFinalMs <= v.elapsedMs))
  );
}

export function isSpeechMeasurementExtension(v: unknown): v is SpeechMeasurementExtension {
  if (!object(v) || !count(v.sequence) || v.sequence === 0) return false;
  if (v.type === 'speech_api_transfer_slice')
    return (
      only(v, [
        'type',
        'interviewId',
        'segmentId',
        'recognition',
        'minuteAt',
        'sequence',
        'requests',
        'sentAudioMs',
      ]) &&
      telemetryUuid(v.interviewId) &&
      telemetryUuid(v.segmentId) &&
      isSpeechRecognitionSource(v.recognition) &&
      isSpeechApiProvider(v.recognition.source) &&
      telemetryTimestamp(v.minuteAt) &&
      v.minuteAt % 60000 === 0 &&
      count(v.requests) &&
      count(v.sentAudioMs) &&
      (v.requests > 0 || v.sentAudioMs > 0)
    );
  if (v.type !== 'speech_recognition_checkpoint' || 'outcome' in v || 'endedBy' in v) return false;
  const { sequence: _sequence, phase, ...run } = v;
  return (
    (phase === 'starting' || phase === 'running' || phase === 'error') &&
    isSpeechRecognitionDetail({
      ...run,
      type: 'speech_recognition',
      outcome: 'cancelled',
      endedBy: 'release',
    })
  );
}
