import { InterviewReveal } from './InterviewReveal';
import { t } from '../i18n';
import { useState } from 'react';
import { useCloudAccount } from '../stores/cloudAccount';
import { exportAccountData } from '../services/accountExport';
import { Button } from './ui/button';
import { Export } from './icons';
import { AccountMigrationPanel } from './AccountMigrationPanel';

export function AccountExportPanel() {
  const status = useCloudAccount(s => s.exportStatus);
  const busy = status === 'busy';
  const error = typeof status === 'object' ? status.error : undefined;
  const [importBusy, setImportBusy] = useState(false);
  return (
    <>
      <AccountMigrationPanel disabled={busy} onBusy={setImportBusy} />
      <section className="account-export-panel" aria-label={t('导出资料')}>
        <div className="settings-entry">
          <div>
            <strong>{t('导出资料')}</strong>
            <p className="settings-hint">{t('导出个人信息、面试记录和知识库。')}</p>
          </div>
          <Button variant="outline" motionKey={busy} disabled={busy || importBusy}
            onClick={() => void exportAccountData().catch(() => { /* Reported via the account store. */ })}>
            <Export size={16} />
            {busy ? t('正在导出…') : t('导出资料')}
          </Button>
        </div>
        <InterviewReveal>
          {status === 'saved' ? (
            <p role="status" className="settings-hint">
              {t('资料已导出。')}
            </p>
          ) : null}
        </InterviewReveal>
        <InterviewReveal>
          {error ? (
            <p role="alert" className="danger-text">
              {t(error)}
            </p>
          ) : null}
        </InterviewReveal>
      </section>
    </>
  );
}
