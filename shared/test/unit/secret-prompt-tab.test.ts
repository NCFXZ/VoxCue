import { afterEach, expect, it, vi } from 'vitest';
import { apiConnections } from '../../src/services/apiConnections';
import type { ApiKeyField } from '../../electron/contracts/apiConnections';

const hooks = vi.hoisted(() => ({ refs: [] as Array<{ current: unknown }>, effect: undefined as (() => void | (() => void)) | undefined,
  states: [] as Array<{ initial: unknown; values: unknown[] }> }));
vi.mock('react', () => ({
  useRef: (current: unknown) => { const ref = { current }; hooks.refs.push(ref); return ref; },
  useState: (value: unknown) => {
    const state = { initial: value, values: [] as unknown[] }; hooks.states.push(state);
    return [value, (next: unknown) => { state.values.push(next); }];
  },
  useLayoutEffect: (effect: () => void | (() => void)) => { hooks.effect = effect; },
}));
import { useSecretPrompt } from '../../src/components/useSecretPrompt';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const control = (options: { disabled?: boolean; visible?: boolean; inert?: boolean; tabIndex?: number } = {}) => ({
  tabIndex: options.tabIndex ?? 0,
  matches: () => !!options.disabled,
  closest: () => options.inert ? {} : null,
  getClientRects: () => options.visible === false ? [] : [{}],
  focus: vi.fn(),
});
it.each(['self-hosted', 'api'] as const)('returns native Shift+Tab to the previous visible %s control', async kind => {
  hooks.refs = []; hooks.effect = undefined; hooks.states = [];
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal('innerWidth', 1024);
  vi.stubGlobal('innerHeight', 768);
  vi.stubGlobal('document', { documentElement: { classList: { contains: () => false } } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { callback(); return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('getComputedStyle', () => ({ visibility: 'visible', backgroundColor: 'rgb(20, 20, 20)', color: 'rgb(240, 240, 240)' }));
  const close = control(), name = control(), url = control(), reveal = control();
  const hidden = control({ visible: false }), disabled = control({ disabled: true }), inert = control({ inert: true }), untabbable = control({ tabIndex: -1 });
  let controls: unknown[] = [];
  const dialog = { open: true, hasAttribute: () => false, getAnimations: () => [], addEventListener: vi.fn(), removeEventListener: vi.fn(),
    querySelectorAll: () => controls, querySelector: () => close };
  const slot = { ...control(), closest: (selector: string) => selector === 'dialog' ? dialog : null,
    getBoundingClientRect: () => ({ left: 1, top: 1, width: 200, height: 36 }) };
  controls = kind === 'self-hosted' ? [close, name, url, hidden, disabled, inert, untabbable, slot, reveal] : [close, slot, reveal];
  let tab!: (requestId: string, backwards: boolean) => void;
  let submitted!: (requestId: string) => void;
  vi.spyOn(apiConnections, 'onTab').mockImplementation(callback => { tab = callback; return vi.fn(); });
  vi.spyOn(apiConnections, 'onFocus').mockReturnValue(vi.fn());
  const stopSubmitted = vi.fn();
  vi.spyOn(apiConnections, 'onSubmitted').mockImplementation(callback => { submitted = callback; return stopSubmitted; });
  vi.spyOn(apiConnections, 'control').mockResolvedValue();
  const start = vi.fn((_requestId: string, _field: ApiKeyField) => new Promise<boolean>(() => {}));
  const prompt = useSecretPrompt(start, vi.fn(), 'Synthetic open failure');
  prompt.slot.current = slot as unknown as HTMLDivElement;
  prompt.revealButton.current = reveal as unknown as HTMLButtonElement;
  const cleanup = hooks.effect!();
  await Promise.resolve(); await Promise.resolve();
  const id = start.mock.calls[0][0];
  expect(start.mock.calls[0][1].clip).toBeUndefined();
  tab('stale-request', true);
  expect(close.focus).not.toHaveBeenCalled(); expect(url.focus).not.toHaveBeenCalled();
  tab(id, true);
  expect((kind === 'self-hosted' ? url : close).focus).toHaveBeenCalledWith({ preventScroll: true });
  for (const skipped of [hidden, disabled, inert, untabbable]) expect(skipped.focus).not.toHaveBeenCalled();
  tab(id, false);
  expect(reveal.focus).toHaveBeenCalledWith({ preventScroll: true });
  const phase = hooks.states.find(state => state.initial === 'opening')!;
  expect(phase.values.at(-1)).toBe('editing');
  submitted('stale-request');
  expect(phase.values.at(-1)).toBe('editing');
  submitted(id);
  expect(phase.values.at(-1)).toBe('saving');
  if (typeof cleanup === 'function') cleanup();
  expect(apiConnections.control).toHaveBeenCalledWith(id, { action: 'cancel' });
  expect(stopSubmitted).toHaveBeenCalledOnce();
  const writes = phase.values.length;
  submitted(id);
  expect(phase.values).toHaveLength(writes);
});
