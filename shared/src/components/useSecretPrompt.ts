import { useLayoutEffect, useRef, useState } from 'react';
import type { ApiKeyField } from '../../electron/contracts/apiConnections';
import { apiConnections } from '../services/apiConnections';
import { userError } from '../services/errors';
import { dialogViewport } from './ui/dialogViewport';

export type SecretPromptResult = boolean | { inputError: string };

function opaqueColor(value: string) {
  const channels = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(value);
  return channels ? '#' + channels.slice(1).map(channel => Number(channel).toString(16).padStart(2, '0')).join('') : undefined;
}

/** Places the main-process secret editor over `slot` and relays its commands.
 * The secret itself never enters the renderer. */
export function useSecretPrompt(
  start: (requestId: string, field: ApiKeyField) => Promise<SecretPromptResult>,
  onFinish: (saved: boolean) => void,
  openFailure: string,
  focus = true,
) {
  const slot = useRef<HTMLDivElement>(null);
  const revealButton = useRef<HTMLButtonElement>(null);
  const active = useRef<string | undefined>(undefined);
  const cancelRequested = useRef(false);
  const finish = useRef(onFinish);
  finish.current = onFinish;
  const begin = useRef(start);
  begin.current = start;
  const [phase, setPhase] = useState<'opening' | 'editing' | 'saving' | 'failed'>('opening');
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const [visible, setVisible] = useState(false);

  useLayoutEffect(() => {
    const node = slot.current!;
    const dialog = node.closest('dialog')!;
    const requestId = crypto.randomUUID();
    let disposed = false;
    let entered = false;
    let frame = 0;
    let last: ApiKeyField | undefined;
    cancelRequested.current = false;
    setPhase('opening');
    setVisible(false);
    function retire() {
      if (active.current !== requestId) return;
      active.current = undefined;
      void apiConnections.control(requestId, { action: 'cancel' }).catch(() => {});
    }
    function fail(cause: unknown) {
      if (disposed) return;
      retire();
      if (cancelRequested.current) {
        finish.current(false);
        return;
      }
      setError(userError(cause, openFailure));
      setPhase('failed');
    }
    function layout() {
      frame = 0;
      if (disposed || !dialog.open || (last && active.current !== requestId)) return;
      const { left, top, width, height } = node.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      const viewport = dialogViewport(node, dialog);
      const visible = {
        left: Math.max(0, viewport.left - left), top: Math.max(0, viewport.top - top),
        right: Math.min(width, viewport.right - left), bottom: Math.min(height, viewport.bottom - top),
      };
      const hidden = visible.right <= visible.left || visible.bottom <= visible.top;
      const clipped = visible.left > 0 || visible.top > 0 || visible.right < width || visible.bottom < height;
      const style = getComputedStyle(node.closest('.api-key-input-frame')!);
      const field: ApiKeyField = {
        x: hidden ? Math.max(0, left) : left,
        y: hidden ? Math.max(0, top) : top,
        width,
        height,
        ...(clipped ? { clip: hidden ? { left: 0, top: 0, right: 0, bottom: 0 } : visible } : {}),
        dark: document.documentElement.classList.contains('dark'),
        background: opaqueColor(style.backgroundColor),
        foreground: opaqueColor(style.color),
        focus,
      };
      if (!last) {
        last = field;
        active.current = requestId;
        setPhase('editing');
        void begin.current(requestId, field).then((result) => {
          if (disposed || active.current !== requestId) return;
          active.current = undefined;
          if (typeof result === 'boolean') return finish.current(result);
          if (cancelRequested.current) return finish.current(false);
          setError(result.inputError);
          setAttempt((value) => value + 1);
        }, fail);
      } else if (
        field.x !== last.x ||
        field.y !== last.y ||
        field.width !== last.width ||
        field.height !== last.height ||
        field.clip?.left !== last.clip?.left || field.clip?.right !== last.clip?.right ||
        field.clip?.top !== last.clip?.top || field.clip?.bottom !== last.clip?.bottom ||
        field.dark !== last.dark ||
        field.background !== last.background ||
        field.foreground !== last.foreground
      ) {
        last = field;
        void apiConnections.control(requestId, { action: 'layout', field }).catch(fail);
      }
    }
    function schedule() {
      if (entered && !disposed && !frame) frame = requestAnimationFrame(layout);
    }
    const resize = new ResizeObserver(schedule);
    resize.observe(node);
    resize.observe(dialog);
    const scroll = node.closest('.dialog-scroll');
    if (scroll) resize.observe(scroll);
    const theme = new MutationObserver(schedule);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    const stopTab = apiConnections.onTab((id, backwards) => {
      if (id !== requestId || active.current !== requestId) return;
      const controls = backwards ? [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
        .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && !control.closest('[inert]') &&
          control.getClientRects().length && getComputedStyle(control).visibility === 'visible') : [];
      const next = backwards ? controls[controls.indexOf(node) - 1]
        ?? dialog.querySelector<HTMLButtonElement>('.dialog-close-button') : revealButton.current;
      next?.focus({ preventScroll: true });
    });
    const stopFocus = apiConnections.onFocus((id) => {
      if (id !== requestId || active.current !== requestId || disposed || !dialog.open) return;
      // A native child HWND does not clear Chromium's logical text focus. Keep
      // that focus on the empty slot so only the native edit can paint a caret.
      if (document.activeElement !== node && dialog.contains(document.activeElement))
        node.focus({ preventScroll: true });
    });
    const stopSubmitted = apiConnections.onSubmitted((id) => {
      if (id !== requestId || active.current !== requestId || disposed || cancelRequested.current || !dialog.open) return;
      setError('');
      setPhase('saving');
    });
    const returnFocus = (event: FocusEvent) => {
      if (window.desktop?.platform !== 'windows' || active.current !== requestId || event.target === node) return;
      // WinForms has a separate input queue; a Chromium focus change alone does
      // not release its edit or hide that queue's caret.
      void apiConnections.control(requestId, { action: 'blur' }).catch(fail);
    };
    dialog.addEventListener('focusin', returnFocus);
    // The native editor is outside Chromium's opacity layer. Let the empty field
    // fade in with the dialog before placing the editor over its final surface.
    const fades = dialog.getAnimations().filter(animation =>
      animation instanceof CSSAnimation && animation.animationName === 'modal-fade-in');
    void Promise.allSettled(fades.map(animation => animation.finished)).then(() => {
      entered = true;
      schedule();
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      theme.disconnect();
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      stopTab();
      stopFocus();
      stopSubmitted();
      dialog.removeEventListener('focusin', returnFocus);
      retire();
    };
  }, [attempt, openFailure, focus]);

  function close() {
    if (!active.current) return finish.current(false);
    if (cancelRequested.current) return;
    cancelRequested.current = true;
    void apiConnections
      .control(active.current, { action: 'cancel' })
      .catch(() => finish.current(false));
  }
  function submit(failure: string) {
    const requestId = active.current;
    if (!requestId || phase !== 'editing') return;
    setPhase('saving');
    setError('');
    void apiConnections.control(requestId, { action: 'submit' }).catch((cause) => {
      if (active.current !== requestId) return;
      setPhase('editing');
      setError(userError(cause, failure));
    });
  }
  function focusField() {
    if (phase === 'failed') setAttempt((value) => value + 1);
    else if (active.current)
      void apiConnections.control(active.current, { action: 'focus' }).catch(() => {});
  }
  function toggleVisibility(fromPointer: boolean) {
    const id = active.current;
    if (!id || phase !== 'editing') return;
    const next = !visible;
    setVisible(next);
    void apiConnections.control(id, { action: 'visibility', visible: next }).then(() => {
      // A pointer click on the eye should allow typing to continue in the native field.
      // Keyboard activation leaves focus on the button for Tab and screen-reader navigation.
      if (fromPointer && active.current === id && document.activeElement === revealButton.current)
        focusField();
    }, (cause) => {
      if (active.current !== id) return;
      setVisible(!next);
      setError(userError(cause, '连接操作失败，请重试。'));
    });
  }
  return { slot, revealButton, active, phase, error, visible, close, submit, focusField, toggleVisibility };
}
