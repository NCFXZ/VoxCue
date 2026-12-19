import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  exposesServerTraffic,
  type SelfHostedServer,
  type SelfHostedServerInput,
  type SelfHostedServerKind,
  type SpeechServerProtocol,
} from '../../electron/contracts/selfHostedServers';
import { t } from '../i18n';
import { selfHostedServers } from '../services/selfHostedServers';
import { Button } from './ui/button';
import { Modal } from './ui/modal';
import { SegmentedControl } from './ui/segmented-control';
import { InterviewReveal } from './InterviewReveal';
import { Loader, ShieldCheck, Warning, X } from './icons';
import { SecretField } from './SecretField';
import { useSecretPrompt } from './useSecretPrompt';
import { useSettingsTarget } from './ui/useSettingsTarget';

export const speechServerProtocolOptions = [
  { value: 'streaming', label: '实时流式' },
  { value: 'sentence', label: '按句上传' },
] as const;

const profileTargets = ['server-profile-changes'] as const;

export function SelfHostedServerDialog({ kind, server, onFinish, focusProfileChanges = false }: {
  kind: SelfHostedServerKind;
  /** Present when editing; an empty token keeps the saved one. */
  server?: SelfHostedServer;
  onFinish(saved: boolean): void;
  focusProfileChanges?: boolean;
}) {
  const id = useId();
  const speech = kind === 'speech';
  const [name, setName] = useState(server?.name ?? '');
  const [url, setUrl] = useState(server?.url ?? '');
  const [model, setModel] = useState(server?.model ?? '');
  const [protocol, setProtocol] = useState<SpeechServerProtocol>(server?.protocol ?? 'streaming');
  const [allowProfileChanges, setAllowProfileChanges] = useState(server?.allowProfileChanges !== false);
  const streaming = speech && protocol === 'streaming';
  const prompt = useSecretPrompt(
    (requestId, field) => selfHostedServers.configure(kind, requestId, field),
    onFinish,
    '无法打开访问令牌输入窗口。',
    false,
  );
  const profileSettings = useRef<HTMLDivElement>(null);
  const addressLabel = useRef<HTMLLabelElement>(null);
  const addressTitle = t('服务地址');
  useLayoutEffect(() => {
    const label = addressLabel.current, group = profileSettings.current;
    if (!label || !group) return;
    // The visible top of a line depends on the font used for the current script.
    const text = document.createRange();
    text.selectNodeContents(label);
    const align = () => {
      group.style.paddingBlockStart = Math.max(0, text.getBoundingClientRect().top - label.getBoundingClientRect().top) + 'px';
    };
    align();
    window.addEventListener('resize', align);
    return () => window.removeEventListener('resize', align);
  }, [addressTitle, speech]);
  useSettingsTarget(profileSettings, !speech && focusProfileChanges && prompt.phase === 'editing' ? profileTargets : undefined);
  const input: SelfHostedServerInput = {
    ...(server ? { id: server.id } : {}),
    kind,
    name: name.trim(),
    url: url.trim(),
    ...(model.trim() && !streaming ? { model: model.trim() } : {}),
    ...(speech ? { protocol } : {}),
    ...(!speech && (!allowProfileChanges || server?.allowProfileChanges !== undefined)
      ? { allowProfileChanges } : {}),
  };
  const draft = JSON.stringify(input);
  // The native field may submit on Enter, so main always holds the current values.
  useEffect(() => {
    const requestId = prompt.active.current;
    if (prompt.phase === 'editing' && requestId)
      void selfHostedServers.draft(requestId, JSON.parse(draft)).catch(() => {});
  }, [draft, prompt.phase, prompt.active]);
  const SubmitIcon = prompt.phase === 'saving' ? Loader : ShieldCheck;
  return (
    <Modal
      title={t(server ? '编辑服务器' : speech ? '添加语音服务器' : '添加自建服务器')}
      className="account-delete-dialog api-key-dialog server-dialog"
      onClose={prompt.close}
      footer={
        <>
          <Button variant="outline" onClick={prompt.close}>
            <X size={16} />
            {t('取消')}
          </Button>
          <Button motionKey={prompt.phase === 'saving'} disabled={prompt.phase !== 'editing'}
            onClick={() => prompt.submit('无法验证服务器。')}>
            <SubmitIcon size={16} />
            {t(prompt.phase === 'saving' ? '正在验证…' : '验证并保存')}
          </Button>
        </>
      }
    >
      <form className="cloud-account-form" onSubmit={(event) => event.preventDefault()}>
        <label>
          {t('名称')}
          <input value={name} maxLength={40} autoComplete="off" data-autofocus="" disabled={prompt.phase === 'saving'}
            onChange={(event) => setName(event.target.value)} />
        </label>
        {speech && (
          <div className="server-dialog-field">
            <div className="server-dialog-row">
              <span id={id + '-protocol'}>{t('接口协议')}</span>
              <SegmentedControl<SpeechServerProtocol> labelledBy={id + '-protocol'} options={speechServerProtocolOptions}
                value={protocol} onChange={setProtocol} disabled={prompt.phase === 'saving'} />
            </div>
            <p className="server-dialog-note">
              {t(streaming
                ? '通过 FunASR 接口实时转写。'
                : '通过 OpenAI 兼容接口按句转写。')}
            </p>
          </div>
        )}
        <div className="server-dialog-field">
          <label ref={addressLabel} htmlFor={id + '-url'}>{addressTitle}</label>
          <div>
            <input id={id + '-url'} type="url" value={url} maxLength={2048} autoComplete="off"
              disabled={prompt.phase === 'saving'}
              placeholder={streaming ? t('wss://主机:10095') : t('https://主机:端口/v1')}
              spellCheck={false} onChange={(event) => setUrl(event.target.value)} />
            <InterviewReveal>
              {exposesServerTraffic(url) ? (
                <p className="server-dialog-note is-warning" role="alert">
                  <Warning size={14} />
                  <span>{t(streaming && new URL(url).protocol === 'ws:'
                    ? '当前 WebSocket 连接未加密，音频将以明文传输'
                    : '未使用 HTTPS，同一网络中的他人可能看到内容。')}</span>
                </p>
              ) : null}
            </InterviewReveal>
          </div>
        </div>
        <div>
          <div className="server-dialog-field">
            <span id={id + '-token'}>
              {t(server?.hasToken ? '访问令牌（留空则保留）' : '访问令牌（可选）')}
            </span>
            <SecretField prompt={prompt} labelId={id + '-token'} show="显示令牌" hide="隐藏令牌" />
          </div>
          <div className="server-model-reveal">
            <InterviewReveal>
              {!streaming ? (
                <label>
                  {t('模型（可选）')}
                  <input value={model} maxLength={200} autoComplete="off" spellCheck={false} disabled={prompt.phase === 'saving'}
                    placeholder={t(speech ? '留空则使用 whisper-1' : '留空则自动获取')}
                    onChange={(event) => setModel(event.target.value)} />
                </label>
              ) : null}
            </InterviewReveal>
          </div>
        </div>
        {!speech && (
          <div className="server-dialog-field" ref={profileSettings}>
            <div className="server-dialog-row server-profile-control" data-settings-target="server-profile-changes">
              <div className="server-dialog-field">
                <span id={id + '-profile'}>{t('允许生成资料修改提案')}</span>
                <p className="server-dialog-note" id={id + '-profile-note'}>
                  {t('关闭后仅参考个人信息回答，不生成资料修改提案。')}
                </p>
              </div>
              <button type="button" className="settings-switch" role="switch"
                aria-labelledby={id + '-profile'} aria-describedby={id + '-profile-note'}
                aria-checked={allowProfileChanges} disabled={prompt.phase !== 'editing'}
                onClick={() => setAllowProfileChanges(value => !value)}>
                <span />
              </button>
            </div>
          </div>
        )}
      </form>
    </Modal>
  );
}
