import type { ReasoningEffort } from './chat';
import type { PersonalInfo } from './profile';
import type { ScreenCapturePermission } from './screenCapture';
import type { SpeechApiProvider, SpeechApiRegion } from './speechApi';

export type AudioSource = 'microphone' | 'system';
export type InterviewInputMode = 'remote' | 'transcription';
export interface InterviewInputState {
  inputMode: InterviewInputMode;
  microphoneMuted: boolean;
  systemAudioMuted?: boolean;
}
export type SpeechModelId = 'paraformer' | 'qwen' | 'server' | 'api';
export type SpeechInferenceDevice = 'cpu' | 'cuda' | 'metal';
export interface SpeechHardware {
  cuda: boolean;
  metal?: boolean;
  qwenCpu?: boolean;
  qwenCpuReason?: 'unsupported-cpu' | 'unavailable';
  reason?:
    'unsupported-gpu' | 'driver-unavailable' | 'driver-outdated' | 'unavailable' | 'platform';
}
export interface AudioDevice {
  id: string;
  name: string;
  source: AudioSource;
  default: boolean;
}
export interface InterviewAccessCheck {
  source: AudioSource;
  status: 'granted' | 'denied' | 'unavailable' | 'error';
  message: string;
}
export interface InterviewAccessReport {
  ready: boolean;
  devices: AudioDevice[];
  checks: InterviewAccessCheck[];
  screenCapture?: ScreenCapturePermission;
}
export interface SpeechOptions {
  sources: AudioSource[];
  microphone?: string;
  system?: string;
  speechModel?: SpeechModelId;
  inferenceDevice?: SpeechInferenceDevice;
  /** Saved speech server id when `speechModel` is `server`. */
  speechServer?: string;
  /** Cloud provider and its model when `speechModel` is `api`. */
  speechProvider?: SpeechApiProvider;
  speechApiModel?: string;
  /** Only Ali has regional credentials; an omitted region means Beijing. */
  speechApiRegion?: SpeechApiRegion;
}
/** How a remote recognizer is reached: one upload per sentence, or a streaming session per sentence. */
export type RemoteSpeechProtocol = 'sentence' | 'funasr' | 'openai' | 'dashscope' | 'volcengine';
/** Main process only: the selected speech server's address and token for one session. */
export interface SpeechServerAccess {
  protocol: RemoteSpeechProtocol;
  url: string;
  token: string;
  model?: string;
  name: string;
  /** Main-process accounting context, never included in public status. */
  usage?: { session: string; provider: SpeechApiProvider; region?: SpeechApiRegion; measurementId?: string };
}
/** Per-socket deltas from actual WebSocket sends; terminal usage for the local ledger is independent. */
export interface SpeechTransferSample {
  id: string;
  sequence: number;
  minuteAt: number;
  requests: number;
  audioMs: number;
}
// Devices/model are confirmed before opening. Input state and autoAnswer can
// change during the session through their controlled runtime operations.
export interface InterviewConfiguration {
  inputMode?: InterviewInputMode;
  mode: 'local' | 'mock';
  options: SpeechOptions;
  aiEnabled: boolean;
  modelId: string;
  effort: ReasoningEffort | 'auto';
  autoAnswer: boolean;
  autoRecord?: boolean;
  profile?: PersonalInfo;
  knowledgeBaseId?: string | null;
  knowledgeBaseName?: string;
}
export type DictationCall =
  | { op: 'start'; microphone?: string }
  | { op: 'stop' | 'status' }
  | { op: 'test' | 'preview'; id: string; options: SpeechOptions }
  | { op: 'test-stop'; id: string };
export type InterviewScreenshotMode = 'attach' | 'only';
export interface InterviewScreenshot {
  id: string;
  preview: string;
}
export type InterviewScreenshotCall =
  { op: 'capture' | 'clear' } | { op: 'remove'; id: string } | { op: 'archive'; ids: string[] };
export type InterviewAnswerRequest = {
  id: string;
  modelId: string;
  effort?: ReasoningEffort;
  question?: string;
  screenshotIds?: string[];
  /** One-shot correlation for an automatic submission; null when the final segment is unknown. */
  automaticTranscriptId?: string | null;
};
export type SpeechCall =
  { op: 'devices' | 'status' | 'pause' | 'stop' } | { op: 'start'; options: SpeechOptions };
// Only the authenticated main-process interview coordinator can create these.
export type SpeechServiceCall =
  | Exclude<SpeechCall, { op: 'start' }>
  | { op: 'start'; options: SpeechOptions; inputState?: InterviewInputState; levelsOnly?: boolean; server?: SpeechServerAccess;
      measurementId?: string; reconnect?: true }
  | { op: 'set-input-state'; state: InterviewInputState }
  | { op: 'cancel-input-state' }
  | { op: 'switch-recognizer'; options: SpeechOptions; server?: SpeechServerAccess; measurementId?: string }
  | { op: 'control-switch'; id: number; action: 'now' | 'cancel' }
  | { op: 'cancel-switch' }
  | { op: 'recording'; directory?: string };
export interface SpeechStatus {
  state: 'idle' | 'loading' | 'running' | 'paused' | 'error';
  model: string;
  error?: string;
  failureSource?: 'model' | 'service' | AudioSource;
  devices?: AudioDevice[];
  recording?: boolean;
  speechModel?: SpeechModelId;
  inferenceDevice?: SpeechInferenceDevice;
  speechServer?: string;
  speechProvider?: SpeechApiProvider;
  speechApiModel?: string;
  speechApiRegion?: SpeechApiRegion;
  chunkMs?: number;
  switching?: 'loading' | 'waiting';
  switchId?: number;
  /** Only on the switch request's reply after an explicit cancellation. */
  switchCancelled?: true;
  /** One-shot stop reply when the recognizer could not flush the current tail. */
  transcriptTailIncomplete?: true;
  /** Recording failed independently of recognition during this interview. */
  recordingError?: string;
  inputState?: InterviewInputState;
}
export interface SpeechSegment {
  id: string;
  source: AudioSource;
  text: string;
  final: boolean;
  startMs: number;
  endMs: number;
  reason?: 'silence' | 'sentence' | 'limit' | 'pause' | 'stop' | 'discontinuity';
  speechModel?: SpeechModelId;
  continuationOf?: string;
  // Beginning of the VAD-confirmed trailing silence on the capture timeline.
  // It is independent of when final decoding / IPC finishes.
  silenceStartMs?: number;
  /** A native capture timestamp was unavailable during this input period. */
  uncertainEndpointClock?: true;
}
export type RemoteSpeechFailure = 'auth' | 'rate_limit' | 'timeout' | 'network' | 'disconnect' | 'response' | 'provider';
export type SpeechEvent =
  | { type: 'api-transfer-meter'; measurementId: string; sample: SpeechTransferSample }
  // Utility-to-main only. The main process consumes this before renderer dispatch.
  | { type: 'recognition-meter'; id: string; phase: 'starting' | 'running' | 'progress' | 'retry' | 'error'; audioMs: number; failureSource?: SpeechStatus['failureSource'] }
  | { type: 'usage'; usage: { id: string; session: string; provider: SpeechApiProvider; region?: SpeechApiRegion; measurementId?: string; audioMs: number } }
  | { type: 'recording'; active: boolean; draining?: true; error?: string }
  | { type: 'speech-start'; source: AudioSource }
  | {
      type: 'audio-progress';
      source: AudioSource;
      pending: boolean;
      processedThroughMs?: number;
    }
  | {
      type: 'gap';
      source: AudioSource;
      message: string;
      /** Present for one failed remote sentence; absent for a source-wide audio discontinuity. */
      segmentId?: string;
      failure?: RemoteSpeechFailure;
    }
  | { type: 'status'; status: SpeechStatus }
  | { type: 'segment'; segment: SpeechSegment }
  | { type: 'activity'; source: AudioSource; speaking: boolean; level: number }
  | {
      type: 'metrics';
      queueMs: number;
      maxQueueMs: number;
      droppedSamples: number;
      discontinuities: number;
      rss: number;
      audioMs: number;
      inferenceMs: number;
    };
