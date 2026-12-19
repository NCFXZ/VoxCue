import type { ReactNode } from 'react';
import { t } from '../i18n';
import { formatMessageTime } from '../services/messageTime';
import type { ChatMessage } from '../services/preparation';
import { copyIcon } from './useCopyFeedback';
import { Button } from './ui/button';

export function ChatMessageActions({
  message,
  timestamp,
  copied,
  onCopy,
  children,
}: {
  message: ChatMessage;
  timestamp?: number;
  copied: boolean | null;
  onCopy(message: ChatMessage): void;
  children?: ReactNode;
}) {
  const Icon = copyIcon(copied);
  const value =
    message.role === 'assistant' && !message.content.trim() ? null : formatMessageTime(timestamp);
  const time = value && (
    <time className="chat-message-time" dateTime={value.dateTime}>
      {t(value.text)}
    </time>
  );
  if (!message.content && !children && !time) return null;
  return (
    <div className="chat-message-actions">
      {children}
      {message.role === 'user' && time}
      {message.content && (
        <Button
          motionKey={copied ?? 'idle'}
          variant="ghost"
          size="icon"
          className="chat-copy"
          aria-label={t(copied === false ? '复制失败' : copied ? '已复制' : '复制')}
          onClick={() => onCopy(message)}
        >
          <Icon size={14} />
        </Button>
      )}
      {message.role === 'assistant' && time}
    </div>
  );
}
