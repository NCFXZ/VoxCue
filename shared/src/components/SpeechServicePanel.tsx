import { ActionTransition } from './ActionTransition';
import { useEffect, useId, useRef, useState } from 'react';
import type { SpeechOptions } from '../../electron/contracts/speech';
import { localSpeechOptions } from '../../electron/contracts/speechSettings';
import {
  defaultSpeechApiModel,
  normalizeSpeechApiModel,
  resolveSpeechApiRegion,
  speechApiProviderIds,
  speechApiProviders,
  speechApiRegions,
  type SpeechApiProvider,
  type SpeechApiRegion,
  type SpeechApiUsage,
} from '../../electron/contracts/speechApi';
import { t, uiLocale } from '../i18n';
import { useInterviewSettings } from '../stores/interviewSettings';
import { useComponents } from '../stores/components';
import { speechApiKeys } from '../services/speechApiKeys';
import { userError } from '../services/errors';
import { Button, MotionButton } from './ui/button';
import { ConfirmDeleteButton } from './ui/confirm-delete-button';
import { InterviewReveal } from './InterviewReveal';
import { ApiKeyDialog } from './ApiKeyDialog';
import { SegmentedControl } from './ui/segmented-control';
import { switchView } from './ui/switchView';
import { ProviderIcon } from './ProviderIcon';
import { SelfHostedServerPanel, type ServerUse } from './SelfHostedServerPanel';
import { ServiceLabel } from './ServiceLabel';
import { ComponentsPanel } from './ComponentsPanel';
import { ApiUsageValues } from './ApiConnectionPanel';
import { ChoiceMenu } from './ui/choice-menu';
import { ArrowUpRight, AudioLines, Edit, Play, Plus, Refresh, Square } from './icons';
import bailian from '../assets/ai/bailian.svg?inline';
import volcengine from '../assets/ai/volcengine.svg?inline';

const methods = [
  { value: 'local', label: '本机模型' },
  { value: 'api', label: 'API 密钥' },
  { value: 'server', label: '自建服务器' },
] as const;
type SpeechView = (typeof methods)[number]['value'];
const brandIcons: Partial<Record<SpeechApiProvider, string>> = { aliyun: bailian, volcengine };

function localOptions(options: SpeechOptions): SpeechOptions {
  return localSpeechOptions(options, useComponents.getState().state);
}

function removeActive(remove: () => Promise<void>) {
  return useInterviewSettings.getState().removeSpeechSource(useComponents.getState().state, remove);
}

export function SpeechApiUsageValues({ usage }: { usage: SpeechApiUsage | string }) {
  const seconds = typeof usage === 'string' ? 0 : Math.floor(usage.audioMs / 1000);
  const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  return <ApiUsageValues metrics={[
    { label: '本机请求', value: typeof usage === 'string' ? usage : usage.requests.toLocaleString(uiLocale()) },
    { label: '识别时长', value: typeof usage === 'string' ? usage : duration },
  ]} />;
}

function SpeechApiUsageCard({ provider, region }: { provider: SpeechApiProvider; region?: SpeechApiRegion }) {
  const scope = `${provider}:${region ?? ''}`;
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ scope: string; busy: boolean; usage?: SpeechApiUsage; error?: string }>();
  const current = result?.scope === scope ? result : undefined;
  const busy = !current || current.busy;
  useEffect(() => {
    let active = true;
    setResult({ scope, busy: true });
    void speechApiKeys.usage(provider, region).then(
      usage => { if (active) setResult({ scope, busy: false, usage }); },
      cause => { if (active) setResult({ scope, busy: false, error: userError(cause, '用量暂不可用。') }); },
    );
    return () => { active = false; };
  }, [provider, region, scope, refresh]);
  return <section className="api-usage account-quota" aria-label={t('API 用量')} aria-busy={busy}>
    <header>
      <strong>{t('API 用量')}</strong>
      <Button type="button" variant="ghost" motionKey={busy} disabled={busy} aria-label={t('刷新用量')}
        onClick={() => setRefresh(value => value + 1)}>
        <Refresh size={16} />{t(busy ? '刷新中…' : '刷新')}
      </Button>
    </header>
    <SpeechApiUsageValues usage={current?.usage ?? t(busy ? '读取中…' : '暂不可用')} />
    <InterviewReveal>{current?.error ? <p className="settings-error" role="status">{t(current.error)}</p> : null}</InterviewReveal>
  </section>;
}

export function SpeechApiProviderSettings({ provider, region, regionsKnown = true, saved, known, active, expanded, onExpand, onSaved, onRegion, enable, disable }: {
  provider: SpeechApiProvider;
  region?: SpeechApiRegion;
  regionsKnown?: boolean;
  saved: boolean;
  known: boolean;
  active: boolean;
  expanded: boolean;
  onExpand(open: boolean): void;
  onSaved(saved: boolean, region?: SpeechApiRegion): void;
  onRegion?(region: SpeechApiRegion): void;
  enable(provider: SpeechApiProvider, region?: SpeechApiRegion): boolean;
  disable(): boolean;
}) {
  const [adding, setAdding] = useState<{ region?: SpeechApiRegion; saved: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const locked = !known || busy;
  const name = t(speechApiProviders[provider].name);
  const icon = brandIcons[provider];
  const details = 'speech-api-settings-' + provider;
  const configure = () => setAdding({ region, saved });
  const run = async (operation: () => Promise<boolean | void> | void) => {
    if (locked) return false;
    setBusy(true);
    setError('');
    try {
      return (await operation()) !== false;
    } catch (cause) {
      setError(userError(cause, '语音 API 密钥操作失败，请重试。'));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="api-service" role="group" aria-label={name} data-actions-pending={!known || undefined}>
      <div className="settings-entry ai-service-row">
        <button type="button" className="ai-service-label api-service-disclosure"
          aria-expanded={expanded} aria-controls={details} onClick={() => onExpand(!expanded)}>
          {icon ? <img className="service-brand-icon" src={icon} alt="" /> : <ProviderIcon provider={provider} />}
          <span>
            <strong>{name}</strong>
            <span className="settings-hint">{t(active ? '当前使用中' : !known ? '暂未验证连接状态' : saved ? '已配置' : '未配置')}</span>
          </span>
        </button>
        {/* Reading existing keys is not an add/remove operation. Keep the disclosure focused. */}
        <div className="ai-service-actions">
          <Button variant="outline" motionKey={active} disabled={locked || (!saved && !active)} onClick={() => void run(() => {
            if (active ? disable() : enable(provider, region)) onExpand(!active);
          })}>
            {active ? <Square size={16} /> : <Play size={16} />}
            {t(active ? '禁用' : '启用')}
          </Button>
          <ActionTransition phase={saved}>
            {saved ? (
              <ConfirmDeleteButton target={name} label="移除密钥" warning="仅移除此设备保存的密钥" failureReported
                iconOnly={false} fixedWidth revision={`${provider}:${region ?? ''}:${saved}`} disabled={locked}
                onConfirm={() => run(async () => {
                  const remove = () => speechApiKeys.remove(provider, region);
                  if (active) {
                    if (!(await removeActive(remove))) return false;
                  } else await remove();
                  // Recheck in case a selection changed while deletion was pending.
                  disable();
                  onSaved(false, region);
                  onExpand(false);
                })} />
            ) : (
              <Button variant="outline" disabled={locked} onClick={configure}>
                <span className="action-caption">
                  <Plus size={16} />
                  {t('添加密钥')}
                </span>
              </Button>
            )}
          </ActionTransition>
        </div>
      </div>
      <div id={details}>
        <InterviewReveal>
          {expanded ? (
            <div className="api-service-details">
              {provider === 'aliyun' && <div className="settings-entry speech-api-region">
                <strong>{t('服务地域')}</strong>
                <ChoiceMenu<SpeechApiRegion> label={t('服务地域')} value={region ?? 'beijing'} className="settings-choice"
                  options={speechApiRegions.map(item => ({ ...item, label: t(item.label) }))}
                  disabled={locked || !!adding || !regionsKnown} onChange={value => onRegion?.(value)} />
              </div>}
              {saved && <SpeechApiUsageCard provider={provider} region={region} />}
              <div className="api-detail-row">
                <span>{t('API 密钥')}</span>
                <div className="api-key-value">
                  {saved && <span className="api-key-mask" aria-hidden="true">•••• ••••</span>}
                  <MotionButton type="button" className="api-text-action" motionKey={saved} disabled={locked} onClick={configure}>
                    <Edit size={14} />
                    {t(saved ? '更换密钥' : '输入 API 密钥')}
                  </MotionButton>
                </div>
                <div className="api-links">
                  <button type="button" className="api-text-action" aria-label={t('获取 API 密钥')}
                    disabled={locked} onClick={() => void run(() => speechApiKeys.open(provider, 'keys', region))}>
                    {t('获取密钥')}<ArrowUpRight size={14} />
                  </button>
                  <button type="button" className="api-text-action" aria-label={t('查看官方账单')}
                    disabled={locked} onClick={() => void run(() => speechApiKeys.open(provider, 'billing', region))}>
                    {t('官方账单')}<ArrowUpRight size={14} />
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </InterviewReveal>
      </div>
      <InterviewReveal>{error ? <p className="settings-error" role="alert">{t(error)}</p> : null}</InterviewReveal>
      {adding && <ApiKeyDialog replacing={adding.saved}
        service={{ name: name + (adding.region ? ` · ${t(speechApiRegions.find(item => item.value === adding.region)!.label)}` : ''),
          configure: (requestId, field) => speechApiKeys.configure(provider, requestId, field, adding.region) }}
        onFinish={(ok) => {
          setAdding(undefined);
          if (ok) { onSaved(true, adding.region); onExpand(true); }
        }} />}
    </div>
  );
}

function SpeechApiRows({ active, enable, disable }: {
  active: SpeechApiProvider | null;
  enable(provider: SpeechApiProvider, region?: SpeechApiRegion): boolean;
  disable(): boolean;
}) {
  const { aliyunRegion, setAliyunRegion, update } = useInterviewSettings();
  const [saved, setSaved] = useState<Partial<Record<SpeechApiRegion, SpeechApiProvider[]>>>({});
  const [expanded, setExpanded] = useState<SpeechApiProvider | null>(active);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    void Promise.allSettled(speechApiRegions.map(item => speechApiKeys.list(item.value))).then(results => {
      if (!current) return;
      const scopes: Partial<Record<SpeechApiRegion, SpeechApiProvider[]>> = {};
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') scopes[speechApiRegions[index].value] = result.value;
        else setError(userError(result.reason, '无法读取语音 API 密钥。'));
      });
      setSaved(scopes);
    });
    return () => { current = false; };
  }, []);
  return (
    <section className="api-connections" aria-label={t('API 密钥')}>
      {speechApiProviderIds.map((provider) => {
        const region = provider === 'aliyun' ? aliyunRegion : undefined;
        const configured = region ? saved[region] : saved.beijing ?? saved.singapore;
        return <SpeechApiProviderSettings key={provider} provider={provider} region={region}
          saved={!!configured?.includes(provider)} known={!!configured}
          regionsKnown={speechApiRegions.every(item => !!saved[item.value])}
          active={active === provider} expanded={expanded === provider} enable={enable} disable={() => {
            const current = useInterviewSettings.getState().configuration.options;
            if (current.speechModel === 'api' && current.speechProvider === provider &&
              resolveSpeechApiRegion(provider, current.speechApiRegion) === region) return disable();
            return false;
          }}
          onRegion={next => {
            if (!saved[next] || next === aliyunRegion) return;
            const current = useInterviewSettings.getState().configuration;
            if (current.options.speechModel !== 'api' || current.options.speechProvider !== 'aliyun') return setAliyunRegion(next);
            update({ ...current, options: saved[next]!.includes('aliyun') ? {
              ...current.options, speechApiRegion: next,
              speechApiModel: normalizeSpeechApiModel('aliyun', current.options.speechApiModel, next) ?? defaultSpeechApiModel('aliyun', next),
            } : localOptions(current.options) }, next);
          }}
          onExpand={(open) => setExpanded(current => open ? provider : current === provider ? null : current)}
          onSaved={(configured, scope) => setSaved(previous => {
            const next = { ...previous };
            for (const { value } of speechApiRegions) {
              if ((provider === 'aliyun' && value !== scope) || !previous[value]) continue;
              next[value] = [...previous[value]!.filter(item => item !== provider), ...(configured ? [provider] : [])];
            }
            return next;
          })} />;
      })}
      <InterviewReveal>
        {error ? <p className="settings-error" role="alert">{t(error)}</p> : null}
      </InterviewReveal>
    </section>
  );
}

export function SpeechServicePanel() {
  const label = useId();
  const content = useRef<HTMLDivElement>(null);
  const { configuration, update, error } = useInterviewSettings();
  const serverId = configuration.options.speechModel === 'server' ? configuration.options.speechServer ?? null : null;
  const apiProvider = configuration.options.speechModel === 'api' ? configuration.options.speechProvider ?? null : null;
  const remote = !!serverId || !!apiProvider;
  const [method, setMethod] = useState<SpeechView>(serverId ? 'server' : apiProvider ? 'api' : 'local');
  const requested = useRef<SpeechView>(method);
  const select = (next: SpeechView) => {
    const previous = requested.current;
    if (previous === next) return;
    requested.current = next;
    const order = (view: SpeechView) => methods.findIndex((item) => item.value === view);
    switchView(
      content.current,
      () => setMethod(next),
      order(next) > order(previous) ? 'forward' : 'back',
      'independent',
    );
  };
  const useLocal = () => {
    const current = useInterviewSettings.getState().configuration;
    return update({ ...current, options: localOptions(current.options) });
  };
  const serverUse: ServerUse = {
    activeId: serverId,
    removeActive,
    async enable(server) {
      const current = useInterviewSettings.getState().configuration;
      return update({ ...current, options: { ...localOptions(current.options), speechModel: 'server', speechServer: server.id } });
    },
    async disable() {
      return useLocal();
    },
    removed(id) {
      const current = useInterviewSettings.getState().configuration.options;
      if (current.speechModel === 'server' && current.speechServer === id) useLocal();
    },
  };
  return (
    <div className="ai-services-panel">
      <p className="settings-hint">{t('使用 API 或自建服务器时，面试音频会发送到该服务识别。')}</p>
      <div className="settings-entry">
        <strong id={label}>{t('识别方式')}</strong>
        <SegmentedControl labelledBy={label} options={methods} value={method} onChange={select} />
      </div>
      <div ref={content}>
        {method === 'local' ? (
          <>
            <div className="api-service" role="group" aria-label={t('本机模型')}>
              <div className="settings-entry ai-service-row">
                <ServiceLabel icon={<AudioLines size={24} />} name={t('本机模型')}
                  status={t(remote ? '未使用' : '当前使用中')} />
                {remote && (
                  <div className="ai-service-actions">
                    <Button variant="outline" onClick={useLocal}>
                      <Play size={16} />
                      {t('启用')}
                    </Button>
                  </div>
                )}
              </div>
            </div>
            {/* Download the local models where local recognition is chosen. */}
            <ComponentsPanel groups={['speech']} />
          </>
        ) : method === 'api' ? (
          <SpeechApiRows active={apiProvider} disable={useLocal} enable={(provider, region) => {
            const current = useInterviewSettings.getState().configuration;
            return update({
              ...current,
              options: {
                ...localOptions(current.options),
                speechModel: 'api',
                speechProvider: provider,
                speechApiModel: defaultSpeechApiModel(provider, region),
                ...(region ? { speechApiRegion: region } : {}),
              },
            });
          }} />
        ) : (
          <SelfHostedServerPanel kind="speech" use={serverUse} />
        )}
      </div>
      <InterviewReveal>
        {error ? <p className="settings-error danger-text" role="alert">{t(error)}</p> : null}
      </InterviewReveal>
    </div>
  );
}
