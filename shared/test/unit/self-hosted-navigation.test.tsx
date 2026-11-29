import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SelfHostedServer } from '../../electron/contracts/selfHostedServers';
import type { ServerUse } from '../../src/components/SelfHostedServerPanel';
import type { SelfHostedServerDialog } from '../../src/components/SelfHostedServerDialog';
import { selfHostedServers } from '../../src/services/selfHostedServers';
import { useGeneralSettings } from '../../src/stores/generalSettings';

const view = vi.hoisted(() => ({
  cursor: 0, values: [] as unknown[], refCursor: 0, refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[], capturePanel: false,
  panel: undefined as { targetServerId?: string; kind: string } | undefined,
  dialog: undefined as Parameters<typeof SelfHostedServerDialog>[0] | undefined,
}));
const auth = vi.hoisted(() => ({ session: { mode: 'deepseek', user: { id: 'other-service', name: '', email: '' } },
  accounts: [], resolved: true, startupChecked: true, waiting: false, loading: false,
  loadAccounts: vi.fn(), connect: vi.fn(), disable: vi.fn() }));
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  return { ...actual, useState(initial: unknown) {
    const index = view.cursor++;
    if (!(index in view.values)) view.values[index] = typeof initial === 'function' ? initial() : initial;
    return [view.values[index], (next: unknown) => {
      view.values[index] = typeof next === 'function' ? next(view.values[index]) : next;
    }];
  }, useRef(initial: unknown) {
    const index = view.refCursor++;
    return view.refs[index] ??= { current: initial };
  }, useEffect(effect: () => void | (() => void)) { view.effects.push(effect); } };
});
vi.mock('../../src/stores/auth', () => ({ useAuth: Object.assign(() => auth, { getState: () => auth }) }));
vi.mock('../../src/stores/cloudAccount', () => ({ useCloudAccount: (select: (state: unknown) => unknown) => select({ state: { localMode: true } }) }));
vi.mock('../../src/components/SelfHostedServerDialog', () => ({ SelfHostedServerDialog: (props: Parameters<typeof SelfHostedServerDialog>[0]) => {
  view.dialog = props;
  return null;
}, speechServerProtocolOptions: [{ value: 'sentence', label: '按句上传' }] }));
vi.mock('../../src/components/SelfHostedServerPanel', async original => {
  const actual = await original<typeof import('../../src/components/SelfHostedServerPanel')>();
  return { ...actual, SelfHostedServerPanel: (props: Parameters<typeof actual.SelfHostedServerPanel>[0]) => {
    view.panel = props;
    return view.capturePanel ? null : actual.SelfHostedServerPanel(props);
  } };
});
import { SelfHostedServerPanel } from '../../src/components/SelfHostedServerPanel';
import { AIServicePanel } from '../../src/components/AIServicePanel';

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const saved = (id: string): SelfHostedServer => ({ id, kind: 'model', name: '合成服务器',
  url: 'https://same.example.test/v1', hasToken: false, allowProfileChanges: false });
beforeEach(() => {
  Object.assign(view, { cursor: 0, values: [], refCursor: 0, refs: [], effects: [], capturePanel: false, panel: undefined, dialog: undefined });
  useGeneralSettings.setState({ language: 'zh-CN' });
  vi.stubGlobal('window', { desktop: { platform: 'windows' } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function render(targetServerId: string, use: ServerUse, kind: 'model' | 'speech' = 'model') {
  view.cursor = view.refCursor = 0;
  view.effects = [];
  view.dialog = undefined;
  return renderToStaticMarkup(<SelfHostedServerPanel kind={kind} use={use} targetServerId={targetServerId} />);
}
const useServer = (): ServerUse => ({ activeId: first, enable: vi.fn(), disable: vi.fn() });

it('opens the exact UUID after asynchronous listing even when two servers have the same address', async () => {
  const pending = Promise.withResolvers<{ selected: string; servers: SelfHostedServer[] }>();
  vi.spyOn(selfHostedServers, 'list').mockReturnValue(pending.promise);
  const select = vi.spyOn(selfHostedServers, 'select');
  const use = useServer();
  render(second, use);
  view.effects[1]();
  expect(view.dialog).toBeUndefined();
  const cleanup = view.effects[0]();
  pending.resolve({ selected: first, servers: [saved(first), saved(second)] });
  await pending.promise;
  render(second, use);
  view.effects[1]();
  render(second, use);
  expect(view.dialog).toMatchObject({ kind: 'model', server: { id: second, allowProfileChanges: false }, focusProfileChanges: true });
  expect(select).not.toHaveBeenCalled();
  expect(use.enable).not.toHaveBeenCalled();
  expect(use.disable).not.toHaveBeenCalled();
  view.dialog!.onFinish(false);
  render(second, use);
  view.effects[1]();
  render(second, use);
  expect(view.dialog).toBeUndefined();
  if (typeof cleanup === 'function') cleanup();
});

it('keeps the list and gives a safe notice when the requested server no longer exists', () => {
  view.values = [[saved(first)]];
  const use = useServer();
  render(second, use);
  view.effects[1]();
  const html = render(second, use);
  expect(view.dialog).toBeUndefined();
  expect(html).toContain('该服务器已被移除，请在自建服务器列表中重新选择。');
  expect(use.enable).not.toHaveBeenCalled();
  expect(use.disable).not.toHaveBeenCalled();
});

it('waits for account controls to unlock before opening the target and never applies a model target to speech', () => {
  view.values = [[saved(first)]];
  const use = { ...useServer(), locked: true };
  render(first, use);
  view.effects[1]();
  expect(view.values[1]).toBeUndefined();
  use.locked = false;
  render(first, use);
  view.effects[1]();
  render(first, use);
  expect(view.dialog?.server?.id).toBe(first);
  view.values[1] = undefined;
  render(second, use, 'speech');
  view.effects[1]();
  expect(view.values[1]).toBeUndefined();
});

it('shows the self-hosted settings tab for a target without changing the currently connected provider', () => {
  view.capturePanel = true;
  renderToStaticMarkup(<AIServicePanel targetServerId={second} />);
  expect(view.panel).toMatchObject({ kind: 'model', targetServerId: second });
  expect(auth.connect).not.toHaveBeenCalled();
  expect(auth.disable).not.toHaveBeenCalled();
});
