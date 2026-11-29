import { t } from '../i18n';
import { InterviewReveal } from './InterviewReveal';
import { PasswordVisibilityButton } from './ui/password-visibility-button';
import type { useSecretPrompt } from './useSecretPrompt';

/** Empty surface the native secret editor is placed over, with its reveal button and error. */
export function SecretField({ prompt, labelId, show, hide }: {
  prompt: ReturnType<typeof useSecretPrompt>;
  labelId: string;
  show: string;
  hide: string;
}) {
  const { slot, revealButton, phase, error, visible, focusField, toggleVisibility } = prompt;
  return (
    <>
      <div className="api-key-input-frame" onPointerDown={(event) => {
        if (event.button !== 0) return;
        if (event.target === event.currentTarget ||
            (event.target === slot.current && document.activeElement === slot.current)) {
          event.preventDefault();
          focusField();
        }
      }}>
        <div
          ref={slot}
          data-api-key-field=""
          className="api-key-input-slot"
          role="group"
          aria-labelledby={labelId}
          aria-describedby={error ? labelId + '-error' : undefined}
          tabIndex={phase === 'editing' || phase === 'failed' ? 0 : -1}
          onFocus={(event) => {
            if (event.target === slot.current) focusField();
          }}
        />
        <PasswordVisibilityButton
          ref={revealButton}
          visible={visible}
          label={t(visible ? hide : show)}
          disabled={phase !== 'editing'}
          onClick={(event) => toggleVisibility(event.detail > 0)}
        />
      </div>
      <InterviewReveal>
        {error ? (
          <p id={labelId + '-error'} className="danger-text" role="alert">
            {t(error)}
          </p>
        ) : null}
      </InterviewReveal>
    </>
  );
}
