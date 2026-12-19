import { t } from '../i18n';
import { useRef, type ReactNode } from 'react';
import * as DropdownMenu from './ui/dropdown-menu';
import { Button } from './ui/button';
import { ConfirmDeleteButton } from './ui/confirm-delete-button';
import { AnimatedCollection } from './ui/AnimatedCollection';
import { Folder, Paperclip, Plus, X } from './icons';
import { usePreparation } from '../stores/preparation';
import { chatFileAccept } from '../services/chatOptions';
import { ModelReasoningControl } from './ReasoningEffortControl';
import { useChatConnection } from '../stores/chatConnection';
import { useAuth } from '../stores/auth';
import { useModelProvider } from './useModelProvider';
export function ChatTools({ actions }: { actions: ReactNode }) {
  const state = usePreparation();
  const connection = useChatConnection();
  const resolved = useAuth((state) => state.resolved);
  const authError = useAuth((state) => state.error);
  const models = connection.models;
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  return (
    <>
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t('添加附件')}
            data-reveal-on-hover
            disabled={!state.chatsReady}
          >
            <Plus size={16} />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="dropdown-content composer-menu"
            side="top"
            align="start"
            sideOffset={10}
          >
            <DropdownMenu.Item className="dropdown-item" onSelect={() => files.current?.click()}>
              <Paperclip size={16} />
              {t('添加文件')}
            </DropdownMenu.Item>
            <DropdownMenu.Item className="dropdown-item" onSelect={() => folder.current?.click()}>
              <Folder size={16} />
              {t('添加文件夹')}
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <div className="composer-model-tools">
        <ModelReasoningControl
          revealOnHover
          models={models}
          modelId={state.modelId}
          onModelChange={state.setModel}
          effort={state.effort}
          onEffortChange={state.setEffort}
          loading={connection.loading}
          catalogVerified={connection.catalogVerified}
          onRequestModels={resolved ? undefined : useAuth.getState().ensure}
          error={connection.error || authError}
          onRefresh={
            connection.live
              ? () => {
                  void connection.load(true, true);
                }
              : resolved ? undefined : useAuth.getState().ensure
          }
          className="composer-tool model-trigger effort-model-trigger"
        />
      </div>
      {actions}
      <input
        ref={files}
        tabIndex={-1}
        className="sr-only"
        type="file"
        multiple
        accept={chatFileAccept}
        aria-label={t('添加聊天文件')}
        disabled={!state.chatsReady}
        onChange={(event) => {
          state.addAttachments(Array.from(event.target.files || []));
          event.target.value = '';
        }}
      />
      <input
        ref={folder}
        tabIndex={-1}
        className="sr-only"
        type="file"
        multiple
        {...{ webkitdirectory: '' }}
        aria-label={t('添加聊天文件夹')}
        disabled={!state.chatsReady}
        onChange={(event) => {
          state.addAttachments(Array.from(event.target.files || []));
          event.target.value = '';
        }}
      />
    </>
  );
}
export function ChatAttachments() {
  const state = usePreparation();
  const provider = useModelProvider();
  // Replacing a file reuses its slot. The committed file remains available
  // to restore on cancel, without a second actionable card for the same path.
  const pending = new Set(state.readingNames);
  const names = new Set([...state.attachments.map(item => item.name), ...pending]);
  return (
    <AnimatedCollection className="chat-attachments" wrapped enabled={state.chatsReady}>
      {[...names].map(name => {
        const item = state.attachments.find(file => file.name === name);
        const ready = !pending.has(name) && item;
        const metadata = Math.ceil((item?.size ?? 0) / 1024) + t(' KB · 本次附件 · 待发送至 ') + provider.dataRecipient;
        return (
          <div className="chat-attachment" key={name} data-motion-revision={ready ? ready.id : 'reading'}>
            {name?.endsWith('/') ? <Folder size={14} /> : <Paperclip size={14} />}
            <span>
              {name}
              {ready ? <small>{metadata}</small> : (
                <small role="status" data-number-width={metadata}>{t('正在读取文件…')}</small>
              )}
            </span>
            {ready ? (
              <ConfirmDeleteButton
                iconOnly
                label={t('移除')}
                target={t('附件：') + name}
                revision={ready.id}
                aria-label={t('移除附件 ') + name}
                warning={t('将移除本次待发送附件，原文件会保留')}
                onConfirm={() => state.removeAttachment(ready.id)}
              />
            ) : (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t('取消读取文件') + (name ? ' ' + name : '')}
                onClick={() => state.cancelDroppedFiles(name)}
              >
                <X size={16} />
              </Button>
            )}
          </div>
        );
      })}
    </AnimatedCollection>
  );
}
