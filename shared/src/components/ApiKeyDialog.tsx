import { useId } from 'react';
import { apiProviders, type ApiConnectionConfig, type ApiKeyField } from '../../electron/contracts/apiConnections';
import { t } from '../i18n';
import { apiConnections } from '../services/apiConnections';
import { Button } from './ui/button';
import { Modal } from './ui/modal';
import { Loader, ShieldCheck, X } from './icons';
import { SecretField } from './SecretField';
import { useSecretPrompt, type SecretPromptResult } from './useSecretPrompt';

export function ApiKeyDialog({
  config,
  replacing = false,
  onFinish,
  service,
}: {
  config?: ApiConnectionConfig;
  replacing?: boolean;
  onFinish(saved: boolean): void;
  /** Another key holder, such as a speech service, with its own configure call. */
  service?: { name: string; configure(requestId: string, field: ApiKeyField): Promise<SecretPromptResult> };
}) {
  const labelId = useId();
  const prompt = useSecretPrompt(
    (requestId, field) => service ? service.configure(requestId, field) : apiConnections.configure(config!, requestId, field),
    onFinish,
    '无法打开 API 密钥输入窗口。',
  );
  const SubmitIcon = prompt.phase === 'saving' ? Loader : ShieldCheck;
  return (
    <Modal
      title={t(replacing ? '更换 API 密钥' : '添加 API 密钥')}
      className="account-delete-dialog api-key-dialog"
      onClose={prompt.close}
      footer={
        <>
          <Button variant="outline" onClick={prompt.close}>
            <X size={16} />
            {t('取消')}
          </Button>
          <Button motionKey={prompt.phase === 'saving'} disabled={prompt.phase !== 'editing'}
            onClick={() => prompt.submit('无法验证 API 密钥。')}>
            <SubmitIcon size={16} />
            {t(prompt.phase === 'saving' ? '正在验证…' : '验证并保存')}
          </Button>
        </>
      }
    >
      <div className="api-key-label" id={labelId}>
        {t('{0} API 密钥', [(service ? service.name : t(apiProviders[config!.provider].name)).replace(/ API$/, '')])}
      </div>
      <SecretField prompt={prompt} labelId={labelId} show="显示密钥" hide="隐藏密钥" />
    </Modal>
  );
}
