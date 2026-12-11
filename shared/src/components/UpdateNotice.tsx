import { useState } from 'react';
import { t, uiLocale } from '../i18n';
import { openChatLink } from '../services/chat';
import { releaseNotesUrl } from '../services/updates';
import { selectUpdateReminder, useUpdates } from '../stores/updates';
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
  const pendingVersion = phase && state?.availableVersion;
  const installing = phase === 'installing';
  const downloaded = phase === 'downloaded';
  const pendingError = state?.error || updateError;
  const details = downloaded
    ? state?.interviewActive
      ? '面试进行中，请结束面试后重启并更新。'
      : '重启 VoxCue 后即可完成安装。'
    : null;
  const summary = installing
    ? t('正在保存聊天并准备更新…')
    : t(phase === 'available' ? '发现新版本 {0}' :
      phase === 'downloading' ? '正在下载 VoxCue {0}' : 'VoxCue {0} 已下载', [pendingVersion]);
  return (
    <InterviewReveal className="component-notice-reveal" resizeChild
      resizeKey={pendingVersion ? `${phase}:${pendingVersion}:${details}:${pendingError}` : error || version || ''}>
      {pendingVersion && state ? (
        <aside className="components-notice update-reminder" aria-label={t('更新提醒')}>
          <div className="settings-notice-body">
            <div>
              <strong role="status">{summary}</strong>
              {details && <p>{t(details)}</p>}
              {pendingError && <p role="alert">{t(pendingError)}</p>}
            </div>
            <div className="update-reminder-actions">
              <ActionTransition>
                {phase === 'downloading' ? (
                  <DownloadButton label="更新" progress={state.progress} onCancel={() => void run('cancel')} />
                ) : (
                  <Button variant="outline" disabled={installing || (downloaded && state.interviewActive)}
                    onClick={() => void run(downloaded ? 'install' : 'download')}>
                    {installing ? <span className="update-spinner" aria-hidden="true"><Loader size={16} /></span>
                      : downloaded ? <Update size={16} /> : <Download size={16} />}
                    {t(installing ? '准备更新…' : downloaded ? '重启并更新' : '下载更新')}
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
