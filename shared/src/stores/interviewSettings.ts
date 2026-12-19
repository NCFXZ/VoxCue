import { create } from 'zustand';
import { defaultInterviewConfiguration } from '../services/speech';
import type { InterviewConfiguration, SpeechOptions } from '../../electron/contracts/speech';
import { localSpeechOptions } from '../../electron/contracts/speechSettings';
import { reasoningEfforts } from '../../electron/contracts/chat';
import { isServerId } from '../../electron/contracts/selfHostedServers';
import { normalizeSpeechApiModel, isSpeechApiProvider, isSpeechApiRegion, resolveSpeechApiRegion, type SpeechApiRegion } from '../../electron/contracts/speechApi';
import type { ComponentState } from '../../electron/contracts/components';
import type { InterviewInputMode } from '../services/interviewInput';
import { rememberServiceModel, resolveServiceModel, serviceModelPreferenceKey } from '../services/serviceModelPreferences';
import { useChatConnection } from './chatConnection';
import { speechConfigurationTarget } from '../../electron/contracts/telemetryOperations';
import { signalTelemetry } from '../services/telemetry';

const settingsKey = 'copilot-interview-settings-v1';
const inputModeKey = 'copilot-interview-input-mode-v1';
const storageError = '面试设置保存失败，请检查本地存储空间。';
function recordSpeechSelection(previous: SpeechOptions, next: SpeechOptions) {
  const target = (options: SpeechOptions) => options.speechModel === 'server' ? 'speech_server' :
    options.speechModel === 'api' && options.speechProvider ? speechConfigurationTarget(options.speechProvider) : undefined;
  const before = target(previous), after = target(next);
  if (before !== after) {
    if (before) signalTelemetry({ type: 'speech_service_selection', target: before, action: 'disable' });
    if (after) signalTelemetry({ type: 'speech_service_selection', target: after, action: 'enable' });
  } else if (after && (after === 'speech_server' && previous.speechServer !== next.speechServer ||
    after === 'speech_aliyun' && resolveSpeechApiRegion('aliyun', previous.speechApiRegion) !== resolveSpeechApiRegion('aliyun', next.speechApiRegion))) {
    signalTelemetry({ type: 'speech_service_selection', target: after, action: 'select' });
  }
}
function readInputMode(): InterviewInputMode {
  try {
    return localStorage.getItem(inputModeKey) === 'transcription' ? 'transcription' : 'remote';
  } catch {
    return 'remote';
  }
}
// A saved remote choice is kept only while its id or provider model is still valid.
function speechChoice(value: Record<string, unknown>): Pick<SpeechOptions, 'speechModel' | 'speechServer' | 'speechProvider' | 'speechApiModel' | 'speechApiRegion'> {
  if (value.speechModel === 'qwen') return { speechModel: 'qwen' };
  if (value.speechModel === 'server' && isServerId(value.speechServer))
    return { speechModel: 'server', speechServer: value.speechServer };
  if (value.speechModel === 'api' && isSpeechApiProvider(value.speechProvider)) {
    const speechApiRegion = value.speechProvider === 'aliyun'
      ? resolveSpeechApiRegion('aliyun', isSpeechApiRegion(value.speechApiRegion) ? value.speechApiRegion : undefined) : undefined;
    const speechApiModel = normalizeSpeechApiModel(value.speechProvider, value.speechApiModel, speechApiRegion);
    if (speechApiModel) return { speechModel: 'api', speechProvider: value.speechProvider, speechApiModel,
      ...(speechApiRegion ? { speechApiRegion } : {}) };
  }
  return { speechModel: 'paraformer' };
}
function readAliyunRegion(): SpeechApiRegion {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(settingsKey);
    const value = raw ? JSON.parse(raw) : {};
    if (value.speechModel === 'api' && value.speechProvider === 'aliyun')
      return isSpeechApiRegion(value.speechApiRegion) ? value.speechApiRegion : 'beijing';
    return isSpeechApiRegion(value.aliyunRegion) ? value.aliyunRegion : 'beijing';
  } catch { return 'beijing'; }
}
function saveSettings(configuration: InterviewConfiguration, aliyunRegion: SpeechApiRegion) {
  localStorage.setItem(settingsKey, JSON.stringify({
    ...(configuration.autoRecord ? { autoRecord: true } : {}),
    microphoneEnabled: configuration.options.sources.includes('microphone'),
    microphone: configuration.options.microphone,
    system: configuration.options.system,
    speechModel: configuration.options.speechModel ?? 'paraformer',
    speechServer: configuration.options.speechServer,
    speechProvider: configuration.options.speechProvider,
    speechApiModel: configuration.options.speechApiModel,
    speechApiRegion: configuration.options.speechApiRegion,
    aliyunRegion,
    inferenceDevice: configuration.options.inferenceDevice ??
      (typeof window !== 'undefined' && window.desktop?.platform === 'macos' ? 'metal' : 'cuda'),
    modelId: configuration.modelId,
    effort: configuration.effort,
  }));
}
function readSettings(): InterviewConfiguration {
  const initial = defaultInterviewConfiguration();
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(settingsKey);
    if (!raw) return initial;
    const value = JSON.parse(raw);
    return {
      ...initial,
      autoRecord: value.autoRecord === true,
      options: {
        sources: value.microphoneEnabled === false ? ['system'] : ['microphone', 'system'],
        microphone: typeof value.microphone === 'string' ? value.microphone : undefined,
        system: typeof value.system === 'string' ? value.system : undefined,
        ...speechChoice(value),
        inferenceDevice: ['cpu', 'cuda', 'metal'].includes(value.inferenceDevice)
          ? value.inferenceDevice
          : typeof window !== 'undefined' && window.desktop?.platform === 'macos'
            ? 'metal'
            : 'cuda',
      },
      modelId: typeof value.modelId === 'string' ? value.modelId : '',
      effort: ['auto', ...reasoningEfforts].includes(value.effort) ? value.effort : 'auto',
    };
  } catch {
    return initial;
  }
}
export const useInterviewSettings = create<{
  inputMode: InterviewInputMode;
  setInputMode(mode: InterviewInputMode): void;
  configuration: InterviewConfiguration;
  aliyunRegion: SpeechApiRegion;
  setAliyunRegion(region: SpeechApiRegion): void;
  error: string | null;
  update(configuration: InterviewConfiguration, aliyunRegion?: SpeechApiRegion): boolean;
  removeSpeechSource(components: ComponentState | null, remove: () => Promise<void>): Promise<boolean>;
  reconcileSpeechModel(state: ComponentState): void;
}>((set, get) => ({
  inputMode: readInputMode(),
  setInputMode(inputMode) {
    if (inputMode !== 'remote' && inputMode !== 'transcription') return;
    try {
      localStorage.setItem(inputModeKey, inputMode);
      set({ inputMode, error: null });
    } catch {
      set({ error: storageError });
    }
  },
  configuration: readSettings(),
  aliyunRegion: readAliyunRegion(),
  setAliyunRegion(region) { get().update(get().configuration, region); },
  error: null,
  update(configuration, region) {
    try {
      const aliyunRegion = region ?? (configuration.options.speechModel === 'api' && configuration.options.speechProvider === 'aliyun'
        ? resolveSpeechApiRegion('aliyun', configuration.options.speechApiRegion)! : get().aliyunRegion);
      saveSettings(configuration, aliyunRegion);
      const { service, models } = useChatConnection.getState();
      const previous = get().configuration;
      if (
        service &&
        (configuration.modelId !== previous.modelId || configuration.effort !== previous.effort) &&
        models.some((model) => model.id === configuration.modelId)
      )
        rememberServiceModel('interview', service, { modelId: configuration.modelId, effort: configuration.effort });
      set({ configuration, aliyunRegion, error: null });
      recordSpeechSelection(previous.options, configuration.options);
      return true;
    } catch {
      set({ error: storageError });
      return false;
    }
  },
  async removeSpeechSource(components, remove) {
    const { configuration, aliyunRegion } = get();
    const local = { ...configuration, options: localSpeechOptions(configuration.options, components) };
    // Persist the fallback before destroying the credential. Keep the displayed
    // choice until IPC succeeds and never roll back a newer user selection.
    try {
      saveSettings(local, aliyunRegion);
    } catch {
      set({ error: storageError });
      return false;
    }
    set({ error: null });
    try {
      await remove();
    } catch (error) {
      if (get().configuration === configuration) {
        try { saveSettings(configuration, get().aliyunRegion); }
        catch { set({ error: storageError }); }
      }
      throw error;
    }
    if (get().configuration === configuration && get().aliyunRegion === aliyunRegion) {
      set({ configuration: local });
      recordSpeechSelection(configuration.options, local.options);
    }
    return true;
  },
  reconcileSpeechModel(state) {
    const configuration = get().configuration;
    const selected = configuration.options.speechModel ?? 'paraformer';
    // A chosen speech server or API is changed only from the speech service settings.
    if (selected === 'server' || selected === 'api') return;
    const missing = selected === 'qwen' ? 'qwen' : 'speech';
    const alternative = selected === 'qwen' ? 'speech' : 'qwen';
    if (
      ['ready', 'needed', 'cancelled'].includes(state.phase) &&
      state.items.some((item) => item.id === missing && item.phase === 'pending') &&
      state.items.some((item) => item.id === alternative && item.phase === 'ready')
    )
      get().update({
        ...configuration,
        options: {
          ...configuration.options,
          speechModel: alternative === 'speech' ? 'paraformer' : 'qwen',
          inferenceDevice: 'cpu',
        },
      });
  },
}));

export function watchInterviewModel() {
  const reconcile = () => {
    const { service, models, live, loading } = useChatConnection.getState();
    if (!live || loading || !service || !models.length) return;
    const { configuration, update } = useInterviewSettings.getState();
    const next = resolveServiceModel('interview', service, models, configuration);
    if (next && (!configuration.aiEnabled || configuration.modelId !== next.modelId || configuration.effort !== next.effort))
      update({ ...configuration, ...next, mode: 'local', aiEnabled: true });
  };
  const changed = (event: StorageEvent) => {
    if (event.key === serviceModelPreferenceKey('interview')) reconcile();
  };
  const unsubscribe = useChatConnection.subscribe((current, previous) => {
    if (current.models !== previous.models || current.service !== previous.service) reconcile();
  });
  window.addEventListener('storage', changed);
  reconcile();
  return () => {
    unsubscribe();
    window.removeEventListener('storage', changed);
  };
}
