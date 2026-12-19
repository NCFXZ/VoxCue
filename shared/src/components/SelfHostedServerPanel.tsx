import { useEffect, useRef, useState } from 'react';
import type {
  SelfHostedServer,
  SelfHostedServerKind,
  SelfHostedServerStatus,
} from '../../electron/contracts/selfHostedServers';
import { t } from '../i18n';
import { selfHostedServers } from '../services/selfHostedServers';
import { userError } from '../services/errors';
import { Button } from './ui/button';
import { AnimatedCollection } from './ui/AnimatedCollection';
import { ConfirmDeleteButton } from './ui/confirm-delete-button';
import { Edit, Play, Plus, Refresh, Server, ServerLink, Square } from './icons';
import { InterviewReveal } from './InterviewReveal';
import { ServiceLabel } from './ServiceLabel';
import { SelfHostedServerDialog, speechServerProtocolOptions } from './SelfHostedServerDialog';

export interface ServerUse {
  /** The server currently used by chat or by interview recognition. */
  activeId: string | null;
  enable(server: SelfHostedServer): Promise<unknown>;
  disable(): Promise<unknown>;
  removeActive?(remove: () => Promise<void>): Promise<boolean>;
  /** Saved selection is refreshed after a change. */
  removed?(id: string): void;
  saved?(id: string): Promise<void>;
  locked?: boolean;
}

function ServerStatusCard({ kind, server }: { kind: SelfHostedServerKind; server: SelfHostedServer }) {
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<SelfHostedServerStatus>();
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let current = true;
    setBusy(true);
    void selfHostedServers.status(server.id).then(
      (value) => { if (current) setStatus(value); },
      () => { if (current) setStatus({ reachable: false }); },
    ).finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [server, refresh]);
  const pending = busy && !status;
  const cells: Array<[string, string]> = [
    [t('连接状态'), pending ? t('读取中…') : t(status?.reachable ? '已连接' : '无法连接')],
    [t('响应延迟'), status?.latencyMs === undefined ? '—' : `${status.latencyMs} ms`],
    kind === 'speech'
      ? [t('识别模型'), server.protocol === 'streaming' ? 'FunASR' : server.model ?? 'whisper-1']
      : [t('可用模型'), server.model ? '1' : status?.models === undefined ? '—' : String(status.models)],
  ];
  return (
    <section className="api-usage account-quota" aria-label={t('服务器状态')} aria-busy={busy}>
      <header>
        <strong>{t('服务器状态')}</strong>
        <Button type="button" variant="ghost" motionKey={busy} disabled={busy} aria-label={t('刷新状态')}
          onClick={() => setRefresh((value) => value + 1)}>
          <Refresh size={16} />
          {t(busy ? '刷新中…' : '刷新')}
        </Button>
      </header>
      <dl className="api-usage-values">
        {cells.map(([label, value]) => (
          <div className="api-usage-line" key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ServerRow({ kind, server, use, expanded, onExpand, onEdit, onChanged, onRemoved, onError }: {
  kind: SelfHostedServerKind;
  server: SelfHostedServer;
  use: ServerUse;
  expanded: boolean;
  onExpand(open: boolean): void;
  onEdit(): void;
  onChanged(): void;
  onRemoved(): void;
  onError(message: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const active = use.activeId === server.id;
  const locked = busy || !!use.locked;
  const details = 'server-settings-' + server.id;
  const protocol = speechServerProtocolOptions.find((item) => item.value === server.protocol);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    onError('');
    try {
      return (await action()) !== false;
    } catch (error) {
      onError(userError(error, '服务器操作失败，请重试。'));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="settings-entry ai-service-row">
        <button type="button" className="ai-service-label api-service-disclosure"
          aria-expanded={expanded} aria-controls={details} onClick={() => onExpand(!expanded)}>
          <Server size={24} />
          <span>
            <strong>{server.name}</strong>
            <span className="settings-hint">{t(active ? '当前使用中' : '已配置')}</span>
          </span>
        </button>
        <div className="ai-service-actions">
          <Button variant="outline" motionKey={active} disabled={locked} onClick={() => void run(async () => {
            if (active) await use.disable();
            else {
              if ((await use.enable(server)) !== false) onExpand(true);
            }
          })}>
            {active ? <Square size={16} /> : <Play size={16} />}
            {t(active ? '禁用' : '启用')}
          </Button>
          <ConfirmDeleteButton target={server.name} label="移除服务器" warning="仅移除此设备保存的服务器"
            iconOnly={false} fixedWidth revision={server} disabled={locked} failureReported
            onConfirm={() => run(async () => {
              if (active && kind === 'model' && (await use.disable()) === false) return false;
              const remove = () => selfHostedServers.remove(server.id);
              if (active && use.removeActive) {
                if (!(await use.removeActive(remove))) return false;
              } else await remove();
              onRemoved();
            })} />
        </div>
      </div>
      <div id={details}>
        <InterviewReveal>
          {expanded ? (
            <div className="api-service-details">
              <ServerStatusCard kind={kind} server={server} />
              <div className="api-detail-row">
                <span>{t('服务地址')}</span>
                <div className="api-key-value">
                  <span>{server.url}</span>
                </div>
              </div>
              {kind === 'speech' && protocol && (
                <div className="api-detail-row">
                  <span>{t('接口协议')}</span>
                  <span>{t(protocol.label)}</span>
                </div>
              )}
              {kind === 'model' && (
                <div className="api-detail-row">
                  <span>{t('资料修改提案')}</span>
                  <div className="api-key-value">
                    <span>{t(server.allowProfileChanges === false ? '已关闭' : '已开启')}</span>
                  </div>
                </div>
              )}
              <div className="api-detail-row">
                <span>{t('访问令牌')}</span>
                <div className="api-key-value">
                  {server.hasToken
                    ? <span className="api-key-mask" aria-hidden="true">•••• ••••</span>
                    : <span className="api-key-unset">{t('未设置')}</span>}
                  {server.hasToken && (
                    <ConfirmDeleteButton target={server.name + ' · ' + t('访问令牌')}
                      label="移除令牌" warning="仅移除此设备保存的访问令牌"
                      inline iconOnly={false} iconSize={14} className="api-text-action api-token-remove"
                      active={expanded} revision={server} disabled={locked} failureReported
                      onConfirm={() => run(async () => {
                        await selfHostedServers.clearToken(server.id);
                        onChanged();
                        await use.saved?.(server.id);
                      })} />
                  )}
                </div>
                <div className="api-links">
                  <button type="button" className="api-text-action" disabled={locked} onClick={onEdit}>
                    <Edit size={14} />
                    {t('编辑服务器')}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </InterviewReveal>
      </div>
    </>
  );
}

export function SelfHostedServerPanel({ kind, use, targetServerId }: {
  kind: SelfHostedServerKind;
  use: ServerUse;
  targetServerId?: string;
}) {
  const [servers, setServers] = useState<SelfHostedServer[]>();
  const [editing, setEditing] = useState<SelfHostedServer | 'new'>();
  const [expanded, setExpanded] = useState<string | null>(use.activeId);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const located = useRef<string | undefined>(undefined);
  useEffect(() => {
    let current = true;
    void selfHostedServers.list().then(
      (value) => { if (current) setServers(value.servers.filter((server) => server.kind === kind)); },
      (cause) => { if (current) setError(userError(cause, '无法读取自建服务器。')); },
    );
    return () => { current = false; };
  }, [kind, revision]);
  useEffect(() => {
    if (!servers || kind !== 'model' || use.locked || !targetServerId || located.current === targetServerId) return;
    located.current = targetServerId;
    const server = servers.find(item => item.id === targetServerId);
    if (server) {
      setError('');
      setExpanded(server.id);
      setEditing(server);
    } else setError('该服务器已被移除，请在自建服务器列表中重新选择。');
  }, [servers, kind, targetServerId, use.locked]);
  const reload = () => setRevision((value) => value + 1);
  return (
    <section className="api-connections" aria-label={t('自建服务器')}>
      <AnimatedCollection className="self-hosted-server-list" enabled={servers !== undefined} waitForDialogExit="change">
        {(servers ?? []).map((server) => (
          <div key={server.id} className="api-service" role="group" aria-label={server.name}>
            <ServerRow kind={kind} server={server} use={use}
              expanded={expanded === server.id}
              onExpand={(open) => setExpanded(open ? server.id : null)}
              onEdit={() => setEditing(server)}
              onChanged={reload}
              onRemoved={() => {
                use.removed?.(server.id);
                reload();
              }}
              onError={setError} />
          </div>
        ))}
      </AnimatedCollection>
      <div className="settings-entry">
        <ServiceLabel icon={<ServerLink size={24} />} name={t('添加服务器')}
          status={kind === 'speech'
            ? t('支持 FunASR 实时接口或 OpenAI 兼容转写接口')
            : t('支持 Ollama、vLLM 等 OpenAI 兼容服务')} />
        <Button variant="outline" disabled={!servers || !!use.locked} onClick={() => setEditing('new')}>
          <Plus size={16} />
          {t('添加')}
        </Button>
      </div>
      <InterviewReveal>
        {error ? <p className="settings-error" role="alert">{t(error)}</p> : null}
      </InterviewReveal>
      {editing && (
        <SelfHostedServerDialog kind={kind} server={editing === 'new' ? undefined : editing}
          focusProfileChanges={editing !== 'new' && editing.id === targetServerId}
          onFinish={(saved) => {
            setEditing(undefined);
            if (saved) {
              reload();
              if (editing !== 'new') void use.saved?.(editing.id).catch((cause) =>
                setError(userError(cause, '服务器操作失败，请重试。')));
            }
          }} />
      )}
    </section>
  );
}
