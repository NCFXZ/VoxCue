import { t } from '../i18n';
import { ArrowUp } from './icons';
import { Button } from './ui/button';

export function FollowLatestButton({
  label,
  busy = false,
  visible = true,
  onClick,
}: {
  label: string;
  busy?: boolean;
  visible?: boolean;
  onClick(): void;
}) {
  return (
    <>
      <Button
        motionKey={busy}
        className="follow-latest"
        type="button"
        variant="outline"
        size="icon"
        aria-label={t(label)}
        aria-busy={busy}
        aria-hidden={!visible}
        onClick={onClick}
        style={visible ? undefined : { display: 'none' }}
      >
        {busy ? (
          <span className="follow-latest-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        ) : (
          <span className="follow-latest-arrow">
            <ArrowUp size={16} />
          </span>
        )}
      </Button>
    </>
  );
}
