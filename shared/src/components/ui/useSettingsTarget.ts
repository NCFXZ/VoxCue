import { createContext, useLayoutEffect, type RefObject } from 'react';
import type { ComponentId } from '../../../electron/contracts/components';
import type { SyncKind } from '../../../electron/contracts/cloudSync';
import { highlightLocation } from './locationHighlight';

export type SettingsTarget =
  | ComponentId
  | 'account-migration'
  | 'sync-conflicts'
  | `sync-${SyncKind}`
  | 'chatgpt'
  | 'copilot'
  | 'speech-model'
  | 'speech-device'
  | 'microphone'
  | 'system'
  | 'audio-devices'
  | 'remote-connection'
  | 'server-profile-changes';

export const ConflictSettingsContext = createContext<((kind?: SyncKind) => void) | null>(null);

/** Some targets, such as model downloads, appear after the catalog has loaded. */
export function useSettingsTarget(
  scope: RefObject<HTMLElement | null>,
  targets?: readonly SettingsTarget[],
) {
  useLayoutEffect(() => {
    if (!targets?.length || !scope.current) return;
    const root = scope.current;
    const initialFocus = document.activeElement;
    let frame = 0;
    const cancelHighlights: Array<() => void> = [];
    const reveal = () => {
      const rows = targets
        .map((id) => root.querySelector<HTMLElement>(`[data-settings-target="${id}"]`))
        .filter((row) => row !== null);
      if (rows.length !== targets.length || rows.some((row) => row.closest('[data-actions-pending]'))) return;
      observer.disconnect();
      // A slow account lookup must not pull focus back after the user has moved on.
      if (document.activeElement !== initialFocus) return;
      const regions = rows.map((row) =>
        row.closest<HTMLElement>('[data-settings-highlight-group]') ?? row,
      );
      for (const region of new Set(regions)) cancelHighlights.push(highlightLocation(region));
      const actionable = rows
        .map((row) => row.querySelector<HTMLElement>('button:enabled, input:enabled'))
        .find((el) => el !== null);
      const focus = actionable ?? rows[0];
      if (!actionable) focus.tabIndex = -1;
      focus.focus({ preventScroll: true });
      const region = regions.find((item) => item.contains(focus))!;
      region.scrollIntoView({
        block: 'center',
        inline: 'nearest',
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    };
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reveal);
    });
    observer.observe(root, { childList: true, subtree: true, attributeFilter: ['data-actions-pending'] });
    frame = requestAnimationFrame(reveal);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const cancel of cancelHighlights) cancel();
    };
  }, [scope, targets]);
}
