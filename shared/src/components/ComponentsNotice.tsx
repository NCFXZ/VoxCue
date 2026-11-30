import { t } from '../i18n';
import {
  componentPresentation,
  hasReadySpeechModel,
  type ComponentId,
} from '../../electron/contracts/components';
import type { SpeechOptions } from '../../electron/contracts/speech';
import { remoteSpeech, speechSelection, speechCpuWarning } from '../../electron/contracts/speechSettings';
import { useComponents } from '../stores/components';
import type { OpenComponentSettings } from '../services/componentSettingsTargets';
import { SettingsNotice } from './SettingsNotice';

export function ComponentsNotice({
  only,
  onSettings,
  onSpeechSettings,
  onPerformanceSettings,
  speechOptions,
}: {
  only?: ComponentId;
  onSettings?: OpenComponentSettings;
  onSpeechSettings?(): void;
  onPerformanceSettings?(): void;
  speechOptions?: SpeechOptions;
}) {
  const state = useComponents((store) => store.checkedState);
  const remote = speechOptions && remoteSpeech(speechOptions);
  const missing = state?.items.filter(
    (item) =>
      item.phase === 'pending' &&
      (only ? item.id === only : !item.optional) &&
      (item.id === 'rag' || !remote) &&
      (item.id !== 'speech' || !hasReadySpeechModel(state)),
  ) ?? [];
  const selected = speechOptions ? speechSelection(speechOptions) : undefined;
  const cpuWarning =
    only !== 'rag' &&
    !missing.length &&
    selected?.speechModel === 'qwen' &&
    selected.inferenceDevice === 'cpu' &&
    state?.items.some((item) => item.id === 'qwen' && item.phase === 'ready');
  const speech = missing.some(item => item.id !== 'rag');
  const rag = missing.some(item => item.id === 'rag');
  return (
    <>
      <SettingsNotice
        visible={Boolean(window.desktop?.components && (speech || cpuWarning))}
        label={cpuWarning ? t('语音推理性能提示') : t('语音组件提示')}
        title={cpuWarning
          ? t('{0}性能受限', [t(componentPresentation.qwen.label)])
          : t('{0}尚未就绪', [t('语音识别')])}
        detail={cpuWarning
          ? t(speechCpuWarning) + t('可在设置中调整识别方式或推理设备。')
          : t('语音识别组件未下载，请下载本机组件，或设置语音 API／自建服务器。')}
        onSettings={() => {
          if (cpuWarning && onPerformanceSettings) onPerformanceSettings();
          else if (onSpeechSettings) onSpeechSettings();
          else onSettings?.({ required: missing.filter(item => item.id !== 'rag').map(item => item.id), anySpeech: !only });
        }}
      />
      <SettingsNotice
        visible={Boolean(window.desktop?.components && rag)}
        label={t('知识库组件提示')}
        title={t('{0}尚未就绪', [t(componentPresentation.rag.label)])}
        detail={t('{0}组件未下载，请在设置中下载或查看进度', [t(componentPresentation.rag.label)])}
        onSettings={() => onSettings?.({ required: ['rag'] })}
      />
    </>
  );
}
