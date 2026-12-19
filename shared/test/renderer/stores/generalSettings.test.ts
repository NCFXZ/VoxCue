import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('主题读取受限时沿用系统，写入失败仍可切换，随后重新保存可消除提示', async () => {
  const setItem = vi.fn().mockImplementationOnce(() => { throw Error('quota'); });
  const getItem = vi.fn(() => { throw Error('unavailable'); });
  vi.stubGlobal('localStorage', { getItem, setItem });
  vi.resetModules();
  const { useGeneralSettings, readTheme } = await import('../../../src/stores/generalSettings');
  expect(useGeneralSettings.getState().theme).toBe('system');
  expect(readTheme()).toBe('system');
  expect(setItem).not.toHaveBeenCalled();
  useGeneralSettings.getState().setTheme('dark');
  expect(useGeneralSettings.getState()).toMatchObject({ theme: 'dark', themeError: expect.stringContaining('未能保存') });
  useGeneralSettings.getState().setTheme('light');
  expect(setItem).toHaveBeenLastCalledWith('copilot-theme', 'light');
  expect(useGeneralSettings.getState()).toMatchObject({ theme: 'light', themeError: null });
});
