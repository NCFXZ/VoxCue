import { useLayoutEffect, useState } from 'react';
import { t } from '../i18n';
import { cn } from '../lib/utils';
import { selectUpdateActionPhase, updateInstallFeedback, useUpdates } from '../stores/updates';
import { Button } from './ui/button';
import { DownloadProgress, useDownloadCancel } from './DownloadButton';
import { Download, Loader, Update, X } from './icons';

export function SidebarUpdate() {
  const updates = useUpdates();
  const phase = selectUpdateActionPhase(updates);
  const { state, run } = updates;
  const downloading = phase === 'downloading';
  const { canCancel, props: cancel } = useDownloadCancel(
    downloading,
    '更新',
    () => void run('cancel'),
  );
  // Keep the outgoing caption and its intrinsic width until the pill has folded.
  // Once cancellation is enabled the pointer may still be over the original icon.
  const [caption, setCaption] = useState(phase);
  useLayoutEffect(() => {
    if (canCancel) setCaption('downloading');
  }, [canCancel]);
  if (!state || !phase) return null;
  const downloaded = phase === 'downloaded';
  const install = updateInstallFeedback(state);
  const checking = phase === 'checking';
  const retry = phase === 'check' || checking;
  const blocked = checking || (downloaded && state.interviewActive);
  const action = retry ? t(checking ? '检查中…' : '检查更新') : downloaded ? t('重启以更新') : t('下载更新');
  const showAction = () => {
    if (!downloading && !install) setCaption(phase);
  };
  const retryCaption = caption === 'check' || caption === 'checking';
  const CaptionIcon = caption === 'downloading' ? X : caption === 'downloaded' || retryCaption ? Update : Download;
  const captionText =
    caption === 'downloading'
      ? t('取消下载')
      : caption === 'downloaded'
        ? t('重启以更新')
        : retryCaption ? t('检查更新') : t('下载更新');
  return (
    <Button
      variant={downloading ? 'outline' : 'ghost'}
      size="icon"
      className={cn('sidebar-update', {
        'download-button is-icon-only': downloading,
        'is-cancellable': canCancel,
        'sidebar-update-expandable': !downloading && !install && !blocked && caption === phase,
      })}
      onPointerEnter={showAction}
      onFocus={showAction}
      data-hover-label={downloading ? t('取消下载') : undefined}
      disabled={state.phase === 'installing' || blocked}
      {...(downloading
        ? cancel
        : {
            'aria-label': install ? t(install.sidebar) : action,
            onClick: () => void run(retry ? 'check' : downloaded ? 'install' : 'download'),
          })}
    >
      <span
        className={cn('sidebar-update-idle', downloading && 'download-button-progress')}
        aria-hidden={downloading ? undefined : true}
      >
        {downloading ? (
          <DownloadProgress label="更新" progress={state.progress} iconOnly />
        ) : install || checking ? (
          <span className="update-spinner">
            <Loader size={16} />
          </span>
        ) : downloaded || retry ? (
          <Update size={16} />
        ) : (
          <Download size={16} />
        )}
      </span>
      <span
        className={cn('sidebar-update-expanded', downloading && 'download-button-cancel')}
        aria-hidden="true"
      >
        <CaptionIcon size={16} />
        <span className="sidebar-update-label">{captionText}</span>
      </span>
    </Button>
  );
}
