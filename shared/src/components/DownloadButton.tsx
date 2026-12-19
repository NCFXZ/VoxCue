import { t } from '../i18n';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from './ui/button';
import { X } from './icons';

interface ProgressProps {
  label: string;
  progress: number | null;
  status?: string;
}
interface DownloadProps extends ProgressProps {
  cancelDelayMs?: number;
  onCancel(): void;
}

export function useDownloadCancel(
  active: boolean,
  label: string,
  onCancel: () => void,
  delay = 500,
) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // The pointer may still be over the action that started this download.
    if (!active) {
      setReady(false);
      return;
    }
    const timer = setTimeout(() => setReady(true), delay);
    return () => clearTimeout(timer);
  }, [active, delay]);
  const canCancel = active && ready;
  return {
    canCancel,
    props: {
      'aria-label': canCancel ? t('{0}，取消下载', [t(label)]) : t('{0}下载中', [t(label)]),
      'aria-disabled': !canCancel,
      onClick: () => {
        if (canCancel) onCancel();
      },
    },
  };
}

export function DownloadProgress({
  label,
  progress,
  status,
  iconOnly,
}: ProgressProps & { iconOnly?: boolean }) {
  const value =
    progress !== null && Number.isFinite(progress)
      ? Math.max(0, Math.min(100, progress))
      : undefined;
  return (
    <>
      <span
        className={`download-ring${value === undefined ? ' is-indeterminate' : ''}`}
        role="progressbar"
        aria-label={t(`${label}下载进度`)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={status}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle className="download-ring-track" cx="12" cy="12" r="9" />
          <circle
            className="download-ring-value"
            cx="12"
            cy="12"
            r="9"
            pathLength="100"
            strokeDasharray={value === undefined ? '25 75' : '100 100'}
            strokeDashoffset={value === undefined ? 0 : 100 - value}
          />
        </svg>
      </span>
      {!iconOnly && (
        <span aria-hidden="true" data-number-width={value !== undefined && !status ? '100%' : undefined}>
          {t(status) || (value === undefined ? t('下载中') : `${Math.floor(value)}%`)}
        </span>
      )}
    </>
  );
}

export function DownloadButton({
  label,
  progress,
  status,
  cancelDelayMs,
  onCancel,
}: DownloadProps) {
  const { canCancel, props } = useDownloadCancel(true, label, onCancel, cancelDelayMs);
  const control = useRef<HTMLButtonElement>(null);
  const idle = useRef<HTMLSpanElement>(null),
    cancel = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    let initial = true;
    const measure = () => {
      const element = control.current;
      if (!element) return;
      const next = {
        idle: Math.max(80, Math.ceil((idle.current?.getBoundingClientRect().width ?? 56) + 32)),
        cancel: Math.max(80, Math.ceil((cancel.current?.getBoundingClientRect().width ?? 48) + 32)),
      };
      if (
        element.style.getPropertyValue('--download-idle-width') === `${next.idle}px` &&
        element.style.getPropertyValue('--download-cancel-width') === `${next.cancel}px`
      )
        return;
      // The parent ActionTransition must measure the final width on this commit.
      // A deferred state update would animate the fallback width and then retarget it.
      const transition = element.style.transition;
      if (initial) element.style.transition = 'none';
      element.style.setProperty('--download-idle-width', `${next.idle}px`);
      element.style.setProperty('--download-cancel-width', `${next.cancel}px`);
      if (initial) {
        element.getBoundingClientRect();
        element.style.transition = transition;
        initial = false;
      }
    };
    const observer = new ResizeObserver(measure);
    if (idle.current) observer.observe(idle.current);
    if (cancel.current) observer.observe(cancel.current);
    measure();
    return () => observer.disconnect();
  }, [status, progress === null]);
  return (
    <Button
      ref={control}
      variant="outline"
      className={`download-button${canCancel ? ' is-cancellable' : ''}`}
      {...props}
    >
      <span ref={idle} className="download-button-progress">
        <span className="action-caption">
          <DownloadProgress label={label} progress={progress} status={status} />
        </span>
      </span>
      <span ref={cancel} className="download-button-cancel" aria-hidden="true">
        <X size={16} />
        {t('取消')}
      </span>
    </Button>
  );
}
