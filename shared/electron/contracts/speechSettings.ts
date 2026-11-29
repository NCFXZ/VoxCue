import type {
  SpeechOptions,
  SpeechHardware,
  InterviewInputMode,
  InterviewInputState,
  AudioSource,
} from './speech';
import { componentPresentation, type ComponentState } from './components';
import { resolveSpeechApiRegion } from './speechApi';

export function cudaUnavailableMessage(hardware: SpeechHardware) {
  switch (hardware.reason) {
    case 'unsupported-gpu':
      return '当前显卡不满足多语言语音识别的 CUDA 要求，请选择 CPU。';
    case 'driver-unavailable':
      return '未检测到可用的 NVIDIA 驱动，请选择 CPU。';
    case 'driver-outdated':
      return 'NVIDIA 驱动版本过旧，请更新驱动或选择 CPU。';
    case 'platform':
      return '当前平台不支持 CUDA，请使用 CPU。';
    default:
      return '未检测到可用的 CUDA 设备，请选择 CPU。';
  }
}

export const speechSwitchCancelled = '语音切换已取消，仍使用原配置。';
export const speechModelLabels = {
  paraformer: componentPresentation.speech.label,
  qwen: componentPresentation.qwen.label,
  server: '自建服务器',
  api: '语音 API',
} as const;
export const unsupportedSpeechCpu = `${speechModelLabels.qwen}需要支持 AVX2 和 FMA 的处理器，请改用${speechModelLabels.paraformer}。`;
export const speechCpuWarning = `${componentPresentation.qwen.label}使用 CPU 时，转写可能出现明显延迟。`;

export function speechSelection(options: SpeechOptions) {
  const speechModel = options.speechModel ?? 'paraformer';
  return {
    speechModel,
    inferenceDevice:
      speechModel === 'qwen' ? (options.inferenceDevice ?? 'cuda') : ('cpu' as const),
    ...(speechModel === 'server' ? { speechServer: options.speechServer } : {}),
    ...(speechModel === 'api' ? { speechProvider: options.speechProvider, speechApiModel: options.speechApiModel,
      ...(options.speechProvider === 'aliyun' ? { speechApiRegion: resolveSpeechApiRegion('aliyun', options.speechApiRegion) } : {}) } : {}),
  };
}

/** Leave remote recognition using an installed local model when one is available. */
export function localSpeechOptions(options: SpeechOptions, state?: ComponentState | null): SpeechOptions {
  const { speechServer: _, speechProvider: __, speechApiModel: ___, speechApiRegion: ____, ...local } = options;
  const ready = (id: 'speech' | 'qwen') => state?.items.some(item => item.id === id && item.phase === 'ready');
  const qwen = ready('qwen') && (options.speechModel === 'qwen' || !ready('speech'));
  return { ...local, speechModel: qwen ? 'qwen' : 'paraformer',
    inferenceDevice: qwen && options.speechModel === 'qwen' ? options.inferenceDevice ?? 'cpu' : 'cpu' };
}

/** Recognition that leaves this computer: a self-hosted server or a cloud API. */
export function remoteSpeech(options: Pick<SpeechOptions, 'speechModel'>) {
  return options.speechModel === 'server' || options.speechModel === 'api';
}

export function speechComponent(options: SpeechOptions) {
  if (remoteSpeech(options)) return undefined;
  return speechSelection(options).speechModel === 'qwen' ? ('qwen' as const) : ('speech' as const);
}

export const speechSegmentationSilenceMs = 500;
export const automaticAnswerSilenceMs = speechSegmentationSilenceMs + 500;

export function questionSource(inputMode: InterviewInputMode = 'remote'): AudioSource {
  return inputMode === 'transcription' ? 'microphone' : 'system';
}
export function inputSources(state: InterviewInputState): AudioSource[] {
  return state.inputMode === 'transcription'
    ? ['microphone']
    : state.microphoneMuted
      ? ['system']
      : ['microphone', 'system'];
}
export function inputSourceEnabled(state: InterviewInputState, source: AudioSource) {
  return source === 'microphone'
    ? !state.microphoneMuted
    : state.inputMode === 'remote' && !state.systemAudioMuted;
}

export function sameAudioCapture(a: SpeechOptions, b: SpeechOptions) {
  return (
    a.sources.length === b.sources.length &&
    a.sources.every((source) => b.sources.includes(source)) &&
    (a.microphone ?? '') === (b.microphone ?? '') &&
    (a.system ?? '') === (b.system ?? '')
  );
}
