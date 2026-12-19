import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SelfHostedServer } from '../../electron/contracts/selfHostedServers';
import { SelfHostedServerPanel, type ServerUse } from '../../src/components/SelfHostedServerPanel';
import { selfHostedServers } from '../../src/services/selfHostedServers';
import { useGeneralSettings } from '../../src/stores/generalSettings';

const rendered = vi.hoisted(() => ({
  servers: [] as SelfHostedServer[],
  state: 0,
  confirm: undefined as undefined | (() => Promise<boolean>),
  confirmLabels: [] as string[],
}));
vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useState(initial: unknown) {
    return actual.useState(rendered.state++ === 0 ? rendered.servers : initial);
  } };
});
vi.mock('../../src/components/ui/confirm-delete-button', () => ({
  ConfirmDeleteButton: ({ label, onConfirm }: { label: string; onConfirm(): Promise<boolean> }) => {
    rendered.confirmLabels.push(label);
    if (label === '移除服务器') rendered.confirm = onConfirm;
    return null;
  },
}));

beforeEach(() => {
  rendered.state = 0;
  rendered.confirm = undefined;
  rendered.confirmLabels = [];
  useGeneralSettings.setState({ language: 'zh-CN' });
});
afterEach(() => {
  vi.restoreAllMocks();
  useGeneralSettings.setState({ language: 'zh-CN' });
});

function fixture(kind: 'model' | 'speech', hasToken = false, allowProfileChanges?: boolean) {
  const server: SelfHostedServer = { id: '11111111-1111-4111-8111-111111111111', kind,
    name: '合成服务器', url: 'https://server.example.test/v1', hasToken,
    ...(kind === 'speech' ? { protocol: 'sentence' } : {}) };
  if (allowProfileChanges !== undefined) server.allowProfileChanges = allowProfileChanges;
  rendered.servers = [server];
  const use: ServerUse = { activeId: server.id, enable: vi.fn(), disable: vi.fn(async () => {}), removed: vi.fn() };
  const html = renderToStaticMarkup(<SelfHostedServerPanel kind={kind} use={use} />);
  return { use, server, html };
}

it.each(['model', 'speech'] as const)('uses one edit-server action for %s address and token settings', kind => {
  for (const hasToken of [false, true]) {
    rendered.state = 0;
    rendered.confirmLabels = [];
    const { html } = fixture(kind, hasToken);
    const actions = [...html.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
      .filter(([button]) => button.includes('编辑服务器'));
    expect(actions).toHaveLength(1);
    expect(actions[0][0]).toMatch(/class="api-text-action"/);
    expect(actions[0][0]).toMatch(/<svg\b[^>]*style="width:14px;height:14px;/);
    expect(html).toMatch(/<div class="api-detail-row"><span>访问令牌<\/span><div class="api-key-value">[\s\S]*?<\/div><div class="api-links"><button\b[^>]*class="api-text-action"[^>]*>[\s\S]*?编辑服务器<\/button><\/div><\/div>/);
    expect(html.indexOf('编辑服务器')).toBeGreaterThan(html.indexOf('访问令牌'));
    expect(html).not.toContain('设置令牌');
    expect(html).not.toContain('更换令牌');
    expect(html).not.toMatch(/>编辑<\/button>/);
    expect(html).toContain('aria-label="服务器状态"');
    expect(html).toContain('<strong>服务器状态</strong>');
    expect(rendered.confirmLabels.includes('移除令牌')).toBe(hasToken);
    expect(html).toContain(hasToken ? 'api-key-mask' : 'api-key-unset');
  }
});

it.each([undefined, true, false])('shows the saved model proposal status before its token footer (%s)', allow => {
  const { html } = fixture('model', true, allow);
  expect(html).toContain('<span>资料修改提案</span>');
  expect(html).toContain(`<span>${allow === false ? '已关闭' : '已开启'}</span>`);
  expect(html.indexOf('资料修改提案')).toBeLessThan(html.indexOf('访问令牌'));
  expect(html).not.toContain('role="switch"');
});

it('does not display the model proposal status in speech details', () => {
  expect(fixture('speech', true).html).not.toContain('资料修改提案');
});

it('translates the model proposal status using the shared UI messages', () => {
  useGeneralSettings.setState({ language: 'en' });
  const { html } = fixture('model', true, false);
  expect(html).toContain('<span>Profile change proposals</span>');
  expect(html).toContain('<span>Disabled</span>');
  expect(html).toContain('aria-label="Server status"');
  expect(html).toContain('Edit server</button>');
});

it.each(['请在面试结束后更改语音服务器。', '无法访问本机自建服务器记录。'])(
  'keeps the active speech choice when server removal fails: %s', async message => {
    const remove = vi.spyOn(selfHostedServers, 'remove').mockRejectedValueOnce(Error(message));
    const { use, server } = fixture('speech');
    expect(await rendered.confirm!()).toBe(false);
    expect(remove).toHaveBeenCalledWith(server.id);
    expect(use.disable).not.toHaveBeenCalled();
    expect(use.removed).not.toHaveBeenCalled();
  },
);

it('changes the speech selection only through the successful removal callback', async () => {
  const completion = Promise.withResolvers<void>();
  vi.spyOn(selfHostedServers, 'remove').mockReturnValueOnce(completion.promise);
  const { use, server } = fixture('speech');
  const pending = rendered.confirm!();
  expect(use.disable).not.toHaveBeenCalled();
  expect(use.removed).not.toHaveBeenCalled();
  completion.resolve();
  expect(await pending).toBe(true);
  expect(use.disable).not.toHaveBeenCalled();
  expect(use.removed).toHaveBeenCalledExactlyOnceWith(server.id);
});

it('still disables the active model server before removing its saved configuration', async () => {
  const remove = vi.spyOn(selfHostedServers, 'remove').mockResolvedValueOnce();
  const { use, server } = fixture('model');
  expect(await rendered.confirm!()).toBe(true);
  expect(use.disable).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith(server.id);
  expect(vi.mocked(use.disable).mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
  expect(use.removed).toHaveBeenCalledExactlyOnceWith(server.id);
});

it('keeps the active model server and token if disabling the connection failed', async () => {
  const remove = vi.spyOn(selfHostedServers, 'remove').mockResolvedValue();
  const { use } = fixture('model', true);
  vi.mocked(use.disable).mockResolvedValueOnce(false);
  expect(await rendered.confirm!()).toBe(false);
  expect(use.disable).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
  expect(use.removed).not.toHaveBeenCalled();
});
