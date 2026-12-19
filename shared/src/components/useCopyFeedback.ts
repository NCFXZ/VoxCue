import { Check, Copy, X } from './icons';
import { useCallback, useEffect, useRef, useState } from 'react';

type CopyItem = { id: string; content: string };

// A failed attempt still belongs to the same message as it streams more text.
export function copyState(result: { content: string; ok: boolean } | null, text: string) {
  if (!result) return null;
  if (result.content === text) return result.ok;
  return !result.ok && text.startsWith(result.content) ? false : null;
}

export function copyIcon(ok: boolean | null | undefined) {
  return ok == null ? Copy : ok ? Check : X;
}

export function useCopyFeedback() {
  const [result, setResult] = useState<(CopyItem & { ok: boolean }) | null>(null);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), result.ok ? 2500 : 600);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = useCallback(async ({ id, content }: CopyItem) => {
    const current = ++request.current;
    let ok = true;
    try {
      await navigator.clipboard.writeText(content);
    } catch {
      ok = false;
    }
    if (current === request.current) setResult({ id, content, ok });
  }, []);
  return { copy, result };
}
