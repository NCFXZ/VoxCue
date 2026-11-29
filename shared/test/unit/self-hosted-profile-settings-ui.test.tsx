import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Children, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SelfHostedServer, SelfHostedServerKind } from '../../electron/contracts/selfHostedServers';
import { SelfHostedServerDialog } from '../../src/components/SelfHostedServerDialog';
import { ApiKeyDialog } from '../../src/components/ApiKeyDialog';
import { selfHostedServers } from '../../src/services/selfHostedServers';
import { useGeneralSettings } from '../../src/stores/generalSettings';

// The native token field and modal lifecycle stay outside this renderer-only fixture.
const view = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, tree: undefined as ReactNode,
  phase: 'editing', targets: undefined as readonly string[] | undefined }));
vi.mock('../../src/components/ui/useSettingsTarget', () => ({
  useSettingsTarget: (_scope: unknown, targets?: readonly string[]) => { view.targets = targets; },
}));
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  return { ...actual,
    useState(initial: unknown) {
      const index = view.cursor++;
      if (!(index in view.values)) view.values[index] = initial;
      return [view.values[index], (next: unknown) => {
        view.values[index] = typeof next === 'function' ? next(view.values[index]) : next;
      }];
    },
    useEffect(effect: () => void) { effect(); },
  };
});
vi.mock('../../src/components/ui/modal', () => ({
  Modal: ({ children }: { children: ReactNode }) => { view.tree = children; return <div>{children}</div>; },
}));
vi.mock('../../src/components/InterviewReveal', () => ({ InterviewReveal: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('../../src/components/SecretField', () => ({ SecretField: () => null }));
vi.mock('../../src/components/useSecretPrompt', () => ({ useSecretPrompt: () => ({
  active: { current: 'synthetic-dialog' }, phase: view.phase, close: vi.fn(), submit: vi.fn(),
}) }));

beforeEach(() => {
  view.values = [];
  view.cursor = 0;
  view.tree = undefined;
  view.phase = 'editing';
  view.targets = undefined;
  useGeneralSettings.setState({ language: 'zh-CN' });
  vi.stubGlobal('window', { desktop: { platform: 'windows', servers: { draft: vi.fn(async () => {}) } } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const server = (allowProfileChanges?: boolean): SelfHostedServer => ({
  id: '11111111-1111-4111-8111-111111111111', kind: 'model', name: 'Synthetic server',
  url: 'https://synthetic.example.test/v1', hasToken: true,
  ...(allowProfileChanges !== undefined ? { allowProfileChanges } : {}),
});
it.each(['model', 'speech'] as const)('locks the submitted %s fields only while verification is saving', kind => {
  const saved = kind === 'model' ? server() : { ...server(), kind, protocol: 'sentence' as const };
  for (const phase of ['opening', 'editing', 'saving']) {
    view.phase = phase;
    const html = render(kind, saved);
    const fields = [...html.matchAll(/<input\b[^>]*>/g)].map(([field]) => field);
    expect(fields).toHaveLength(3);
    for (const field of fields) expect(field.includes('disabled=""')).toBe(phase === 'saving');
    if (kind === 'speech') {
      const protocols = [...html.matchAll(/<button\b[^>]*role="radio"[^>]*>/g)].map(([button]) => button);
      expect(protocols).toHaveLength(2);
      for (const protocol of protocols) expect(protocol.includes('disabled=""')).toBe(phase === 'saving');
    }
  }
});
function render(kind: SelfHostedServerKind = 'model', saved?: SelfHostedServer, focusProfileChanges = false) {
  view.cursor = 0;
  return renderToStaticMarkup(<SelfHostedServerDialog kind={kind} server={saved} onFinish={vi.fn()}
    focusProfileChanges={focusProfileChanges} />);
}
function findSwitch(node: ReactNode): { onClick(): void } | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ role?: string; onClick(): void; children?: ReactNode }>(child)) continue;
    if (child.props.role === 'switch') return child.props;
    const found = findSwitch(child.props.children);
    if (found) return found;
  }
}

it('starts enabled and carries a changed choice through the existing draft interface', () => {
  const draft = vi.spyOn(selfHostedServers, 'draft').mockResolvedValue();
  expect(render()).toMatch(/role="switch"[^>]*aria-checked="true"/);
  expect(draft.mock.lastCall![1]).not.toHaveProperty('allowProfileChanges');
  findSwitch(view.tree)!.onClick();
  expect(render()).toMatch(/role="switch"[^>]*aria-checked="false"/);
  expect(draft.mock.lastCall![1]).toMatchObject({ kind: 'model', allowProfileChanges: false });
  findSwitch(view.tree)!.onClick();
  expect(render()).toMatch(/role="switch"[^>]*aria-checked="true"/);
  expect(draft.mock.lastCall![1]).not.toHaveProperty('allowProfileChanges');
});

it.each([undefined, true, false])('retains the saved setting when editing (%s) without adding a legacy default', allow => {
  const draft = vi.spyOn(selfHostedServers, 'draft').mockResolvedValue();
  const saved = server(allow);
  const html = render('model', saved);
  expect(html).toContain(`aria-checked="${allow !== false}"`);
  expect(draft.mock.lastCall![1]).toMatchObject({ id: saved.id, kind: 'model' });
  if (allow === undefined) expect(draft.mock.lastCall![1]).not.toHaveProperty('allowProfileChanges');
  else expect(draft.mock.lastCall![1].allowProfileChanges).toBe(allow);
});

it.each(['zh-CN', 'en'] as const)('labels the model-only control and explanation in %s', language => {
  useGeneralSettings.setState({ language });
  const html = render();
  expect(html).toContain(language === 'zh-CN' ? '允许生成资料修改提案' : 'Allow profile change proposals');
  expect(html).toContain(language === 'zh-CN' ? '关闭后仅参考个人信息回答，不生成资料修改提案。'
    : 'When off, personal information is used only as context for answers. No profile change proposals are generated.');
  expect(html).toMatch(/role="switch"[^>]*aria-labelledby="[^"]+-profile"[^>]*aria-describedby="[^"]+-profile-note"/);
});

it('does not expose or submit the model-only setting for speech servers or hosted API keys', () => {
  const draft = vi.spyOn(selfHostedServers, 'draft').mockResolvedValue();
  expect(render('speech')).not.toContain('role="switch"');
  expect(draft.mock.lastCall![1]).not.toHaveProperty('allowProfileChanges');
  view.cursor = 0;
  const api = renderToStaticMarkup(<ApiKeyDialog config={{ provider: 'deepseek' }} onFinish={vi.fn()} />);
  expect(api).not.toContain('role="switch"');
  expect(api).not.toContain('允许生成资料修改提案');
});

it('locates the requested profile switch only once native input is ready without changing its value', () => {
  const saved = server(false);
  view.phase = 'opening';
  expect(render('model', saved, true)).toContain('aria-checked="false"');
  expect(view.targets).toBeUndefined();
  view.phase = 'editing';
  const html = render('model', saved, true);
  expect(view.targets).toEqual(['server-profile-changes']);
  expect(html).toContain('data-settings-target="server-profile-changes"');
  expect(html).toContain('aria-checked="false"');
  render('speech', undefined, true);
  expect(view.targets).toBeUndefined();
});
