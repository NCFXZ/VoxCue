import { t } from '../i18n';
import * as DropdownMenu from './ui/dropdown-menu';
import { useEffect, useRef, useState } from 'react';
import { usePreparation } from '../stores/preparation';
import { Modal } from './ui/modal';
import {
  CommentEdit,
  History,
  Database,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  Refresh,
  X,
  LogIn,
  LogOut,
  Loader,
} from './icons';
import { Button } from './ui/button';
import { ConfirmDeleteButton } from './ui/confirm-delete-button';
import { AppLogo } from './AppLogo';
import { useChatConnection } from '../stores/chatConnection';
import { useAuth } from '../stores/auth';
import { providerInfo } from '../services/providers';
import { isAccountUsageLow } from '../services/accountUsageSummary';
import { AccountUsageSummary } from './AccountUsageSummary';
import { SidebarUpdate } from './SidebarUpdate';
import { InterviewReveal } from './InterviewReveal';
import { SelectionLabel } from './SelectionLabel';
import { SidebarSelectionIndicator } from './SidebarSelectionIndicator';
import { AnimatedCollection } from './ui/AnimatedCollection';
function ConversationDot({ streaming, unread }: { streaming: boolean; unread?: boolean }) {
  return (
    <span className="conversation-indicator" aria-hidden="true">
      <span
        className="conversation-dot"
        data-state={streaming ? 'streaming' : unread ? 'unread' : 'read'}
      />
    </span>
  );
}

interface Props {
  userName: string;
  accountLabel: string;
  localMode?: boolean;
  page: 'preparation' | 'history' | 'knowledge';
  onNavigate(page: 'preparation' | 'history' | 'knowledge', prepare?: () => void): void;
  collapsed: boolean;
  onCollapse(): void;
  onNew(): void;
  onSettings(): void;
  onLogout(): Promise<string | null>;
}
export function Sidebar({
  userName,
  accountLabel,
  localMode = false,
  page,
  onNavigate,
  collapsed,
  onCollapse,
  onNew,
  onSettings,
  onLogout,
}: Props) {
  const connection = useChatConnection();
  const checked = useAuth((state) => state.resolved || state.startupChecked);
  const provider = useAuth((state) => state.session?.mode);
  const preparation = usePreparation();
  const sidebar = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!connection.live) return;
    return useChatConnection.getState().watchUsage();
  }, [connection.live]);
  const lowUsage = connection.live && isAccountUsageLow(connection.usage);
  const remaining = !connection.live ? (
    t(checked ? '未连接 AI 服务' : '暂未验证连接状态')
  ) : connection.loadingUsage && !connection.usageLoaded ? (
    t('正在读取 AI 服务用量…')
  ) : provider && provider !== 'demo' && !connection.usageError && connection.usage?.status !== 'available' ? (
    t('{0} 已连接', [providerInfo(provider).name])
  ) : connection.usageError ? (
    t(connection.usageError)
  ) : (
    <AccountUsageSummary usage={connection.usage} mode="sidebar" />
  );
  const [logout, setLogout] = useState<{ busy: boolean; error?: string } | null>(null);
  return (
    <aside
      ref={sidebar}
      className={`sidebar sidebar-selection-host ${collapsed ? 'collapsed' : ''}`}
    >
      <SidebarSelectionIndicator container={sidebar} />
      <div className="sidebar-heading">
        <span className="sidebar-wordmark">
          <AppLogo size={24} /> <strong>VoxCue</strong>
        </span>
        <Button
          motionKey={collapsed}
          className="sidebar-toggle-button"
          variant="ghost"
          size="icon"
          onClick={onCollapse}
          aria-label={collapsed ? t('展开侧栏') : t('收起侧栏')}
          aria-expanded={!collapsed}
        >
          {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
        </Button>
      </div>
      <nav aria-label={t('主导航')}>
        <button
          className="nav-item"
          aria-label={t('新对话')}
          onClick={onNew}
          disabled={!preparation.chatsReady}
        >
          <CommentEdit size={18} />
          <span>{t('新对话')}</span>
          <span className="nav-create-symbol" aria-hidden="true">
            ＋
          </span>
        </button>
        <button
          className={`nav-item ${page === 'history' ? 'active' : ''}`}
          aria-label={t('面试记录')}
          aria-current={page === 'history' ? 'page' : undefined}
          onClick={() => onNavigate('history')}
        >
          <History size={18} />
          <SelectionLabel>{t('面试记录')}</SelectionLabel>
        </button>
        <button
          className={`nav-item ${page === 'knowledge' ? 'active' : ''}`}
          aria-label={t('知识库')}
          aria-current={page === 'knowledge' ? 'page' : undefined}
          onClick={() => onNavigate('knowledge')}
        >
          <Database size={18} />
          <SelectionLabel>{t('知识库')}</SelectionLabel>
        </button>
      </nav>
      <AnimatedCollection
        className="sidebar-conversations"
        label={t('聊天记录')}
        enabled={preparation.chatsReady}
        before={<p className="section-caption" aria-hidden="true">{t('聊天记录')}</p>}
      >
        {preparation.conversations
          .slice()
          .reverse()
          .map((conversation) => {
            const streaming = conversation.messages.some((message) => message.status === 'streaming');
            return (
              <div
                key={conversation.id}
                data-motion-revision={JSON.stringify([conversation.title, !conversation.messages.length])}
                className={`conversation-row ${preparation.activeConversation === conversation.id && page === 'preparation' ? 'active' : ''}`}
              >
                <button
                  className="conversation"
                  aria-current={
                    preparation.activeConversation === conversation.id && page === 'preparation'
                      ? 'page'
                      : undefined
                  }
                  aria-label={`${conversation.title}${streaming ? t('，正在回复') : conversation.unread ? t('，回复完成，尚未查看') : ''}${!conversation.messages.length ? t('，未发送草稿') : ''}`}
                  onClick={() => onNavigate('preparation', () => preparation.selectConversation(conversation.id))}
                >
                  <ConversationDot streaming={streaming} unread={conversation.unread} />
                  <span className="conversation-title">
                    {conversation.title}
                    {!conversation.messages.length && <small>{t(' · 草稿')}</small>}
                  </span>
                </button>
                <ConfirmDeleteButton
                  iconOnly
                  compact
                  className="conversation-delete"
                  target={t('对话：') + conversation.title}
                  revision={conversation.id + ':' + conversation.title}
                  active={!collapsed}
                  aria-label={t('删除对话：') + conversation.title}
                  onConfirm={() => preparation.deleteConversation(conversation.id)}
                />
              </div>
            );
          })}
      </AnimatedCollection>
      <div className="sidebar-bottom">
        <div className="local-note">
          <div className="sidebar-status-row">
            <SidebarUpdate />
          </div>
          <InterviewReveal className="sidebar-retry-reveal">{!collapsed && connection.error && (
            <button className="status-retry" onClick={() => void connection.load(true, true)}>
              <Refresh size={14} />
              {t('重新加载模型')}
            </button>
          )}</InterviewReveal>
        </div>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button className="user-button" aria-label={t('用户菜单')}>
              <span className="avatar">{userName.slice(0, 1).toUpperCase()}</span>
              <span className="user-info">
                <strong title={accountLabel}>{accountLabel}</strong>
                <small className={lowUsage ? 'account-usage-low' : undefined}>{remaining}</small>
              </span>
              <DropdownMenu.TriggerChevron />
            </button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              className="dropdown-content user-menu"
              side="top"
              align="start"
              sideOffset={8}
            >
              <DropdownMenu.Item className="dropdown-item" onSelect={onSettings}>
                <Settings size={16} />
                {t('设置')}
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="dropdown-separator" />
              <DropdownMenu.Item className="dropdown-item" onSelect={() => setLogout({ busy: false })}>
                {localMode ? <LogIn size={16} /> : <LogOut size={16} />}
                {localMode ? t('返回登录') : t('退出登录')}
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      {logout && (
        <Modal
          title={localMode ? t('返回登录') : t('退出登录')}
          onClose={() => { if (!logout.busy) setLogout(null); }}
        >
          <p>
            {localMode ? t('返回登录后') : t('退出后')}
            {t(
              '，正在生成的回复会停止，未保存的个人信息编辑会丢失。普通聊天、附件草稿和已保存资料会保留。',
            )}
          </p>
          <InterviewReveal className="logout-error" resizeKey={logout.error ?? ''}>
            {logout.error ? <p role="alert" className="inline-error">{t(logout.error)}</p> : null}
          </InterviewReveal>
          <div className="dialog-footer">
            <Button variant="outline" data-autofocus disabled={logout.busy} onClick={() => setLogout(null)}>
              <X size={16} />
              {t('取消')}
            </Button>
            <Button
              motionKey={logout.busy}
              disabled={logout.busy}
              variant="dangerGhost"
              onClick={async () => {
                setLogout({ busy: true });
                const error = await onLogout();
                setLogout(error ? { busy: false, error } : null);
              }}
            >
              {logout.busy ? <Loader size={16} /> : localMode ? <LogIn size={16} /> : <LogOut size={16} />}
              {localMode ? t('返回登录') : t('退出登录')}
            </Button>
          </div>
        </Modal>
      )}
    </aside>
  );
}
