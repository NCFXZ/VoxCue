import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import type { ComponentCall, ComponentState } from '../../electron/contracts/components';
import { useGeneralSettings } from '../../src/stores/generalSettings';

const view = vi.hoisted(() => ({
  state: null as ComponentState | null,
  settled: new Map(),
  run: vi.fn(),
  remove: undefined as undefined | { onConfirm(): Promise<boolean>; failureReported(): boolean },
  error: null as string | null,
  buttons: [] as Array<{ disabled?: boolean; onClick(): Promise<void> }>,
  downloads: [] as Array<{ progress: number | null; status?: string; cancelDelayMs: number; onCancel(): void }>,
}));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useRef: () => ({ current: view.settled }),
}));
vi.mock('../../src/stores/components', async original => {
  const { useComponents } = await original<typeof import('../../src/stores/components')>();
  // SSR snapshots normally use the initial store. Read the live download request instead.
  const read = () => ({ ...useComponents.getState(), state: view.state, error: view.error,
    run: (call: ComponentCall) =>
      call.op === 'remove' ? view.run(call) : useComponents.getState().run(call) });
  return { useComponents: Object.assign(read, { getState: read, setState: useComponents.setState }) };
});
vi.mock('../../src/components/ActionTransition', () => ({ ActionTransition: ({ children }: { children: ReactNode }) => children }));
vi.mock('../../src/components/InterviewReveal', () => ({ InterviewReveal: ({ children }: { children: ReactNode }) => children }));
vi.mock('../../src/components/ui/button', () => ({ Button: (props: { children: ReactNode; disabled?: boolean; onClick(): Promise<void> }) => {
  view.buttons.push(props); return <button disabled={props.disabled}>{props.children}</button>;
} }));
vi.mock('../../src/components/DownloadButton', () => ({ DownloadButton: (props: (typeof view.downloads)[number]) => {
  view.downloads.push(props); return <button>{props.status ?? 'synthetic-progress'}</button>;
} }));
vi.mock('../../src/components/ui/confirm-delete-button', () => ({
  ConfirmDeleteButton: (props: typeof view.remove) => {
    view.remove = props;
    return <button>remove</button>;
  },
}));
import { ComponentsPanel } from '../../src/components/ComponentsPanel';
import { useComponents } from '../../src/stores/components';

function render() {
  view.buttons = []; view.downloads = []; view.remove = undefined;
  return renderToStaticMarkup(<ComponentsPanel />);
}
const ragText = (html: string) => html.slice(html.indexOf('data-component-id="rag"'));
const ragProgress = (html: string) => {
  const row = ragText(html);
  expect(row).toContain('data-number-width="85.0 MB"');
  return row.replace(/<[^>]*>/g, '');
};
beforeEach(() => {
  useComponents.setState({ state: null, error: null, requestedDownload: undefined });
  vi.stubGlobal('window', { desktop: { async components(call: unknown) { await view.run(call); return view.state; } } });
  useGeneralSettings.setState({ language: 'zh-CN' });
  view.settled = new Map(); view.run.mockReset(); view.error = null;
  view.state = { revision: 1, phase: 'needed', error: null, items: [
    { id: 'speech', label: 'speech', bytes: 100, received: 0, phase: 'pending' },
    { id: 'qwen', label: 'qwen', bytes: 200, received: 0, phase: 'pending', optional: true },
    { id: 'rag', label: 'rag', bytes: 85_000_000, received: 0, phase: 'pending' },
  ] };
});
afterEach(() => vi.unstubAllGlobals());

it('offers a local status retry only for a failed scan and clears it after recovery', async () => {
  Object.assign(view.state!, { phase: 'error', error: '缓存检查失败', retryCheck: true });
  const html = render();
  expect(html).toContain('重新检查');
  expect(html.match(/role="alert"/g)).toHaveLength(1);
  await view.buttons.at(-1)!.onClick();
  expect(view.run).toHaveBeenCalledExactlyOnceWith({ op: 'status' });
  Object.assign(view.state!, { phase: 'needed', error: null, retryCheck: false });
  expect(render()).not.toContain('重新检查');
  Object.assign(view.state!, { phase: 'error', error: '删除失败' });
  expect(render()).not.toContain('重新检查');
});

it.each(['ipc', 'service', 'unreported'])('only requests a fallback for an unreported removal failure (%s)', async failure => {
  const state = view.state!;
  state.items[2].phase = 'ready';
  state.removable = true;
  render();
  view.run.mockImplementationOnce(async () => {
    if (failure === 'ipc') view.error = '本地组件操作失败，请重试。';
    if (failure === 'service') state.error = '组件删除失败，请检查文件占用与目录权限后重试。';
    return false;
  });
  expect(await view.remove!.onConfirm()).toBe(false);
  expect(view.remove!.failureReported()).toBe(failure !== 'unreported');
  expect(view.run).toHaveBeenCalledExactlyOnceWith({ op: 'remove', id: 'rag' });
  const html = render();
  expect(html.includes('重新检查')).toBe(failure === 'ipc');
  if (failure === 'unreported') expect(html).not.toContain('role="alert"');
  else expect(html).toContain(view.error ?? state.error!);
});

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
  expect(ragProgress(render())).toContain('8.5 MB / 85.0 MB');
  expect(view.downloads[0]).toMatchObject({ progress: 10, status: undefined });
  // Retrying an archive from the other source starts that archive at zero bytes.
  item.received = 0;
  const retrying = render();
  expect(ragProgress(retrying)).toContain('0.0 MB / 85.0 MB');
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

it('cancels the batch from its active row even when opened in another window', () => {
  const state = view.state!;
  state.downloadId = 'batch';
  state.phase = 'downloading';
  state.items[2].phase = 'downloading';
  render();
  expect(view.downloads).toHaveLength(1);
  view.downloads[0].onCancel();
  expect(view.run).toHaveBeenCalledExactlyOnceWith({ op: 'cancel', id: 'batch' });
});

it('reopens a preflight from another window with only its own component cancellable', () => {
  view.state!.downloadId = 'rag';
  expect(ragText(render())).toContain('正在检查本地组件…');
  expect(view.buttons).toHaveLength(2);
  expect(view.buttons.every(button => button.disabled)).toBe(true);
  expect(view.downloads).toHaveLength(1);
  view.downloads[0].onCancel();
  expect(view.run).toHaveBeenCalledExactlyOnceWith({ op: 'cancel', id: 'rag' });
});

it.each(['cancelled', 'error'] as const)('restores retry after %s and retains cancellation or failure feedback', async phase => {
  let finish!: (result: boolean) => void;
  view.run.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; })).mockResolvedValue(true);
  render();
  const pending = view.buttons[2].onClick();
  render();
  if (phase === 'cancelled') {
    view.downloads[0].onCancel();
    expect(view.run).toHaveBeenLastCalledWith({ op: 'cancel', id: 'rag' });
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
