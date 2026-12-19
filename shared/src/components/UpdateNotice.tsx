import { useState } from 'react';
import { t, uiLocale } from '../i18n';
import { openChatLink } from '../services/chat';
import { releaseNotesUrl } from '../services/updates';
import { selectUpdateReminder, updateInstallFeedback, useUpdates } from '../stores/updates';
import { InterviewReveal } from './InterviewReveal';
import { ActionTransition } from './ActionTransition';
import { DownloadButton } from './DownloadButton';
import { BulletList, Download, Loader, Update } from './icons';
import { NoticeCloseButton } from './NoticeActions';
import { Button } from './ui/button';

export function UpdateNotice() {
  const version = useUpdates(state => state.noticeVersion);
  const noticeError = useUpdates(state => state.noticeError);
  const dismiss = useUpdates(state => state.dismissNotice);
  const phase = useUpdates(selectUpdateReminder);
  const state = useUpdates(store => store.state);
  const updateError = useUpdates(store => store.error);
  const run = useUpdates(store => store.run);
  const dismissReminder = useUpdates(store => store.dismissReminder);
  const [linkError, setLinkError] = useState<string | null>(null);
  const url = releaseNotesUrl(uiLocale());
  const error = noticeError || linkError;
  const checking = phase === 'checking';
  const retry = phase === 'check' || checking;
  const install = updateInstallFeedback(state);
  const downloaded = phase === 'downloaded';
  const pendingError = state?.error || updateError;
  const details = downloaded
    ? state?.interviewActive
      ? '面试进行中，请结束面试后重启并更新。'
      : '重启 VoxCue 后即可完成安装。'
    : null;
  const summary = retry
    ? t(checking ? '正在检查更新…' : '更新提醒')
    : install
      ? t(install.summary)
      : t(phase === 'available' ? '发现新版本 {0}' :
        phase === 'downloading' ? '正在下载 VoxCue {0}' : 'VoxCue {0} 已下载', [state?.availableVersion]);
  const action = retry ? (checking ? '检查中…' : '检查更新') : install?.label ?? (downloaded ? '重启并更新' : '下载更新');
  return (
    <InterviewReveal className="component-notice-reveal" resizeChild
      resizeKey={phase ? `${summary}:${details}:${pendingError}` : error || version || ''}>
      {phase && state ? (
        <aside className="components-notice update-reminder" aria-label={t('更新提醒')}>
          <div className="settings-notice-body">
            <div>
              <strong role="status">{summary}</strong>
              {details && <p>{t(details)}</p>}
              {pendingError && <p role="alert">{t(pendingError)}</p>}
            </div>
            <div className="update-reminder-actions">
              <ActionTransition phase={phase === 'downloading' && state.progress === null ? 'starting' : install?.label ?? phase}>
                {phase === 'downloading' ? (
                  <DownloadButton label="更新" progress={state.progress} onCancel={() => void run('cancel')} />
                ) : (
                  <Button variant="outline" disabled={checking || state.phase === 'installing' || (downloaded && state.interviewActive)}
                    onClick={() => void run(retry ? 'check' : downloaded ? 'install' : 'download')}>
                    <span className="action-caption">
                      {install || checking ? <span className="update-spinner" aria-hidden="true"><Loader size={16} /></span>
                        : downloaded || retry ? <Update size={16} /> : <Download size={16} />}
                      {t(action)}
                    </span>
                  </Button>
                )}
              </ActionTransition>
              <NoticeCloseButton label={t('暂时关闭更新提醒')} onClick={dismissReminder} />
            </div>
          </div>
        </aside>
      ) : version && (
        <aside className="components-notice" aria-label={t('更新完成')}>
          <div className="settings-notice-body">
            <div>
              <strong role="status">{t('已更新至 VoxCue {0}', [version])}</strong>
              {error && <p role="alert">{t(error)}</p>}
            </div>
            <Button variant="ghost" asChild>
              <a href={url} onClick={event => {
                event.preventDefault();
                setLinkError(null);
                void openChatLink(url).catch(() => setLinkError('无法打开更新日志，请稍后重试。'));
              }}><BulletList size={16} />{t('查看更新日志')}</a>
            </Button>
            <NoticeCloseButton label={t('关闭提示')} onClick={dismiss} />
          </div>
        </aside>
      )}
    </InterviewReveal>
  );
}
