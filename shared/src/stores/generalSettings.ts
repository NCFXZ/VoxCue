import { create } from 'zustand';
import {
  isUILanguage,
  systemUILanguage,
  type UILanguage,
} from '../../electron/contracts/uiLanguage';

const languageKey = 'voxcue-language-v1';
const themeKey = 'copilot-theme';
export type Theme = 'light' | 'dark' | 'system';
export function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(themeKey);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Keep the stored preference untouched when reads are temporarily unavailable.
  }
  return 'system';
}
function readLanguage(): UILanguage {
  try {
    const saved = localStorage.getItem(languageKey);
    if (isUILanguage(saved)) return saved;
  } catch {
    // An unavailable preference store must not prevent the login page from loading.
  }
  return typeof window !== 'undefined' && window.desktop?.systemLanguage
    ? window.desktop.initialLanguage ?? window.desktop.systemLanguage
    : systemUILanguage(typeof navigator === 'undefined' ? undefined : navigator.language);
}

export const useGeneralSettings = create<{
  theme: Theme;
  themeError: string | null;
  setTheme(theme: Theme): void;
  language: UILanguage;
  error: string | null;
  setLanguage(language: UILanguage): void;
  connect(): () => void;
}>((set) => ({
  theme: readTheme(),
  themeError: null,
  setTheme(theme) {
    try {
      localStorage.setItem(themeKey, theme);
      set({ theme, themeError: null });
    } catch {
      set({ theme, themeError: '主题已应用，但未能保存。请重新选择主题。' });
    }
  },
  language: readLanguage(),
  error: null,
  setLanguage(language) {
    if (!isUILanguage(language)) return;
    try {
      localStorage.setItem(languageKey, language);
      set({ language, error: null });
    } catch {
      set({ error: '语言设置保存失败，请重试。' });
    }
  },
  connect() {
    const stored = (event: StorageEvent) => {
      if (event.key === languageKey || event.key === null) set({ language: readLanguage() });
    };
    window.addEventListener('storage', stored);
    return () => window.removeEventListener('storage', stored);
  },
}));
