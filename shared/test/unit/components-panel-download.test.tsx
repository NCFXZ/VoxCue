import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import type { ComponentState } from '../../electron/contracts/components';
import { useGeneralSettings } from '../../src/stores/generalSettings';

const view = vi.hoisted(() => ({
  state: null as ComponentState | null,
  requested: undefined as unknown,
  settled: new Map(),
  run: vi.fn(),
  buttons: [] as Array<{ disabled?: boolean; onClick(): Promise<void> }>,
  downloads: [] as Array<{ progress: number | null; status?: string; cancelDelayMs: number; onCancel(): void }>,
}));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useRef: () => ({ current: view.settled }),
  useState: () => [view.requested, (value: unknown) => { view.requested = value; }],
}));
vi.mock('../../src/stores/components', () => ({ useComponents: () => ({ state: view.state, error: null, run: view.run }) }));
vi.mock('../../src/components/ActionTransition', () => ({ ActionTransition: ({ children }: { children: ReactNode }) => children }));
vi.mock('../../src/components/InterviewReveal', () => ({ InterviewReveal: ({ children }: { children: ReactNode }) => children }));
vi.mock('../../src/components/ui/button', () => ({ Button: (props: { children: ReactNode; disabled?: boolean; onClick(): Promise<void> }) => {
  view.buttons.push(props); return <button disabled={props.disabled}>{props.children}</button>;
} }));
vi.mock('../../src/components/DownloadButton', () => ({ DownloadButton: (props: (typeof view.downloads)[number]) => {
  view.downloads.push(props); return <button>{props.status ?? 'synthetic-progress'}</button>;
} }));
vi.mock('../../src/components/ui/confirm-delete-button', () => ({ ConfirmDeleteButton: () => <button>remove</button> }));
import { ComponentsPanel } from '../../src/components/ComponentsPanel';

function render() {
  view.buttons = []; view.downloads = [];
  return renderToStaticMarkup(<ComponentsPanel />);
}
const ragText = (html: string) => html.slice(html.indexOf('data-component-id="rag"'));
beforeEach(() => {
  vi.stubGlobal('window', { desktop: { components() {} } });
  useGeneralSettings.setState({ language: 'zh-CN' });
  view.requested = undefined; view.settled = new Map(); view.run.mockReset();
  view.state = { revision: 1, phase: 'needed', error: null, items: [
    { id: 'speech', label: 'speech', bytes: 100, received: 0, phase: 'pending' },
    { id: 'qwen', label: 'qwen', bytes: 200, received: 0, phase: 'pending', optional: true },
    { id: 'rag', label: 'rag', bytes: 85_000_000, received: 0, phase: 'pending' },
  ] };
});
afterEach(() => vi.unstubAllGlobals());

it('bridges cache checking and source selection without returning the selected download to pending', async () => {
  let finish!: (result: boolean) => void;
  view.run.mockReturnValue(new Promise<boolean>(resolve => { finish = resolve; }));
  expect(ragText(render())).toContain('85.0 MB · 尚未下载');
  const pending = view.buttons[2].onClick();
  expect(view.run).toHaveBeenCalledExactlyOnceWith({ op: 'download', id: 'rag' });
  const item = view.state!.items[2];
  for (const phase of ['pending', 'checking', 'pending'] as const) {
    item.phase = phase;
    view.state!.phase = phase === 'checking' ? 'checking' : 'needed';
    const html = render();
    expect(ragText(html)).toContain('正在检查本地组件…');
    expect(ragText(html)).not.toContain('尚未下载');
    expect(view.downloads[0]).toMatchObject({ progress: null, status: '检查中…', cancelDelayMs: 500 });
    expect(view.buttons).toHaveLength(2);
    expect(view.buttons.every(button => button.disabled)).toBe(true);
  }
  item.phase = 'downloading'; item.received = 8_500_000; view.state!.phase = 'downloading';
  expect(ragText(render())).toContain('8.5 MB / 85.0 MB');
  expect(view.downloads[0]).toMatchObject({ progress: 10, status: undefined });
  // Retrying an archive from the other source starts that archive at zero bytes.
  item.received = 0;
  const retrying = render();
  expect(ragText(retrying)).toContain('0.0 MB / 85.0 MB');
  expect(view.downloads[0]).toMatchObject({ progress: 0, status: undefined });
  expect(retrying).not.toContain('role="alert"');
  item.phase = 'verifying'; view.state!.phase = 'verifying';
  expect(ragText(render())).toContain('正在校验并准备…');
  expect(view.downloads[0]).toMatchObject({ progress: null, status: '校验中' });
  item.phase = 'ready'; view.state!.phase = 'needed'; finish(true); await pending;
  expect(ragText(render())).toContain('85.0 MB');
  expect(view.downloads).toEqual([]);
  expect(view.buttons.every(button => !button.disabled)).toBe(true);
});

it.each(['cancelled', 'error'] as const)('restores retry after %s and retains cancellation or failure feedback', async phase => {
  let finish!: (result: boolean) => void;
  view.run.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; })).mockResolvedValue(true);
  render();
  const pending = view.buttons[2].onClick();
  render();
  if (phase === 'cancelled') {
    view.downloads[0].onCancel();
    expect(view.run).toHaveBeenLastCalledWith({ op: 'cancel' });
  }
  view.state!.phase = phase;
  view.state!.error = phase === 'error' ? '组件下载或校验失败。' : null;
  finish(false); await pending;
  const html = render();
  expect(ragText(html)).toContain('85.0 MB · 尚未下载');
  expect(view.downloads).toEqual([]);
  expect(view.buttons.every(button => !button.disabled)).toBe(true);
  if (phase === 'error') expect(html).toContain('role="alert">组件下载或校验失败。');
  else expect(html).not.toContain('role="alert"');
});
