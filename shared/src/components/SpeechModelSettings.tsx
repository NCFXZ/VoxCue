import { t } from '../i18n';
import type {
  SpeechOptions,
  SpeechModelId,
  SpeechInferenceDevice,
} from '../../electron/contracts/speech';
import {
  remoteSpeech,
  speechModelLabels,
  speechSelection,
  speechCpuWarning,
} from '../../electron/contracts/speechSettings';
import { resolveSpeechApiRegion, speechApiModels, speechApiProviders, speechApiRegions } from '../../electron/contracts/speechApi';
import { ChoiceMenu } from './ui/choice-menu';
import { InterviewReveal } from './InterviewReveal';
import { useComponentReady } from '../stores/components';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSpeechHardware } from './useSpeechHardware';
import { selfHostedServers } from '../services/selfHostedServers';
import type { SelfHostedServer } from '../../electron/contracts/selfHostedServers';

export function SpeechModelSettings({
  options,
  onChange,
  disabled = false,
  allowParaformer = false,
  switchStatus,
  children,
  onManage,
}: {
  options: SpeechOptions;
  onChange(options: SpeechOptions): void;
  disabled?: boolean;
  allowParaformer?: boolean;
  switchStatus?: ReactNode;
  children?: ReactNode;
  /** Opens the speech service settings, where remote recognition is chosen. */
  onManage?(): void;
}) {
  const qwenReady = useComponentReady('qwen');
  const paraformerReady = useComponentReady('speech');
  const hardware = useSpeechHardware();
  const selected = speechSelection(options);
  const acceleration = hardware?.metal ? 'metal' : hardware?.cuda ? 'cuda' : undefined;
  const deviceAvailable =
    selected.inferenceDevice === 'cpu' || selected.inferenceDevice === acceleration;
  const fallbackAttempted = useRef(false);
  const remote = remoteSpeech(selected);
  const provider = selected.speechModel === 'api' ? options.speechProvider : undefined;
  const [metadata, setServer] = useState<SelfHostedServer>();
  const server = metadata?.kind === 'speech' && metadata.id === options.speechServer ? metadata : undefined;
  useEffect(() => {
    setServer(undefined);
    if (selected.speechModel !== 'server') return;
    let current = true;
    void selfHostedServers.list().then(
      (value) => { if (current) setServer(value.servers.find((item) => item.kind === 'speech' && item.id === options.speechServer)); },
      () => {},
    );
    return () => { current = false; };
  }, [selected.speechModel, options.speechServer]);
  const region = provider ? resolveSpeechApiRegion(provider, options.speechApiRegion) : undefined;
  const regionName = speechApiRegions.find(item => item.value === region)?.label;
  const remoteName = provider ? t(speechApiProviders[provider].name) + (regionName ? ` · ${t(regionName)}` : '') : server?.name ?? t(speechModelLabels.server);
  const choose = (speechModel: SpeechModelId, inferenceDevice: SpeechInferenceDevice) => {
    const { speechServer: _, speechProvider: __, speechApiModel: ___, speechApiRegion: ____, ...rest } = options;
    onChange({ ...rest, speechModel, inferenceDevice });
  };
  // Remote choices are listed as `server` or `api:<model>` beside the local models.
  const remoteChoices = provider
    ? speechApiModels(provider, region).map((model) => ({
      value: 'api:' + model.id, label: `${t(model.label)} · ${remoteName}`,
    }))
    : selected.speechModel === 'server'
      ? [{ value: 'server', label: server
        ? `${server.protocol === 'streaming' ? 'FunASR' : server.model ?? 'whisper-1'} · ${remoteName}` : remoteName }]
      : [];
  useEffect(() => {
    if (
      hardware &&
      !deviceAvailable &&
      !disabled &&
      !fallbackAttempted.current &&
      selected.speechModel === 'qwen' &&
      selected.inferenceDevice !== 'cpu'
    ) {
      fallbackAttempted.current = true;
      onChange({ ...options, inferenceDevice: 'cpu' });
    }
  }, [
    hardware,
    deviceAvailable,
    disabled,
    selected.speechModel,
    selected.inferenceDevice,
    options,
    onChange,
  ]);
  return (
    <div className="speech-model-settings">
      <div className="speech-model-group" role="group" aria-label={t('回答生成')}>
        {children}
      </div>
      <div
        className="speech-recognition-settings"
        role="group"
        aria-label={t('语音识别')}
        data-settings-highlight-group
      >
        <div className="speech-model-group">
          <div className="speech-setting-row" data-settings-target="speech-model">
            <span className="speech-setting-label">{t('语音模型')}</span>
            <ChoiceMenu<string>
              label={t('语音识别模型')}
              value={provider ? 'api:' + options.speechApiModel : selected.speechModel}
              disabled={disabled && !allowParaformer}
              options={[
                {
                  value: 'paraformer',
                  label: t(speechModelLabels.paraformer) + (paraformerReady ? '' : t('（未下载）')),
                  disabled: !paraformerReady,
                },
                {
                  value: 'qwen',
                  label: t(speechModelLabels.qwen) + (qwenReady ? '' : t('（未下载）')),
                  disabled: disabled || !qwenReady || !hardware,
                },
                ...remoteChoices,
              ]}
              onChange={(value) => {
                if (value.startsWith('api:')) onChange({ ...options, speechApiModel: value.slice(4) });
                else if (value === 'paraformer' || value === 'qwen')
                  choose(value, value === 'paraformer' ? 'cpu' : (acceleration ?? 'cpu'));
              }}
            />
          </div>
          {!remote && <div className="speech-setting-row" data-settings-target="speech-device">
            <span className="speech-setting-label">{t('推理设备')}</span>
            <ChoiceMenu<SpeechInferenceDevice>
              label={t('语音推理设备')}
              value={deviceAvailable ? selected.inferenceDevice : 'cpu'}
              displayLabel={!hardware && !deviceAvailable ? t('读取中…') : undefined}
              disabled={
                disabled || !qwenReady || !acceleration || selected.speechModel === 'paraformer'
              }
              options={[
                ...(hardware?.cuda ? [{ value: 'cuda' as const, label: t('CUDA（推荐）') }] : []),
                ...(hardware?.metal ? [{ value: 'metal' as const, label: t('Metal（推荐）') }] : []),
                { value: 'cpu', label: 'CPU' },
              ]}
              onChange={(inferenceDevice) => onChange({ ...options, inferenceDevice })}
            />
          </div>}
        </div>
        <InterviewReveal>
          {remote ? (
            <p className="speech-model-notices is-info" role="status">
              {t('音频将发送至 {0} 识别。', [remoteName])}
              {onManage && (
                <button type="button" className="api-text-action" onClick={onManage}>{t('更改')}</button>
              )}
            </p>
          ) : null}
        </InterviewReveal>
        <InterviewReveal>
          {hardware && selected.speechModel === 'qwen' && selected.inferenceDevice === 'cpu' ? (
            <p className="speech-model-notices danger-text" role="alert">
              {t(speechCpuWarning)}
              {acceleration === 'metal'
                ? t('建议使用 Metal。')
                : acceleration === 'cuda'
                  ? t('建议使用 CUDA。')
                  : t('建议选择{0}。', [t(speechModelLabels.paraformer)])}
            </p>
          ) : null}
        </InterviewReveal>
        {switchStatus}
      </div>
    </div>
  );
}
