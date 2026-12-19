import { beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UpdateState } from '../../electron/contracts/updates';
import { SidebarUpdate } from '../../src/components/SidebarUpdate';
import { UpdateNotice } from '../../src/components/UpdateNotice';
import { UpdatesPanel } from '../../src/components/UpdatesPanel';
import { useGeneralSettings } from '../../src/stores/generalSettings';

const view = vi.hoisted(() => ({
  state: {} as UpdateState,
  error: null,
  noticeVersion: null,
  noticeError: null,
  manualDownloadVersion: null as string | null,
  dismissedReminder: null,
  run: vi.fn(),
  dismissReminder: vi.fn(),
}));
vi.mock('../../src/stores/updates', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/stores/updates')>(),
  useUpdates: (select?: (store: typeof view) => unknown) => select ? select(view) : view,
}));

beforeEach(() => {
  useGeneralSettings.setState({ language: 'zh-CN' });
  view.manualDownloadVersion = null;
  view.state = {
    revision: 0, currentVersion: '1.5.3', autoDownload: false, phase: 'available',
    availableVersion: '1.5.4', progress: null, lastCheckedAt: null,
    message: null, error: null, interviewActive: false,
  };
});

it.each([
  ['zh-CN', '更新日志', '问题反馈', '第三方许可', 'https://voxcue.com.cn/changelog/'],
  ['en', 'Release notes', 'Report an issue', 'Third-party licenses', 'https://voxcue.com.cn/en/changelog/'],
] as const)('shows the three About links in %s', (language, notes, feedback, licenses, notesUrl) => {
  useGeneralSettings.setState({ language });
  const html = renderToStaticMarkup(<UpdatesPanel />);
  const links = Array.from(html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g), match => match.slice(1));
  expect(links).toEqual([
    [notesUrl, notes],
    ['https://github.com/NCPub/VoxCue-release/issues', feedback],
    ['https://github.com/NCPub/VoxCue-release/blob/main/THIRD_PARTY_NOTICES.md', licenses],
  ]);
});

it('shows only the restart action for a downloaded update, even when an interview blocks installation', () => {
  view.state.phase = 'downloaded';
  view.state.interviewActive = true;
  const html = renderToStaticMarkup(<UpdatesPanel />);
  const buttons = html.match(/<button\b[^>]*>.*?<\/button>/g) ?? [];
  expect(buttons.some(button => button.includes('检查更新'))).toBe(false);
  expect(buttons.find(button => button.includes('重启并更新'))).toContain('disabled');
});

it.each([
  ['zh-CN', '正在检查…', '正在检查更新…', '准备更新…', '正在准备更新'],
  ['en', 'Checking…', 'Checking for updates…', 'Preparing update…', 'Preparing update'],
] as const)('keeps the restart controls stable until the install check becomes visible in %s',
  (language, checking, summary, preparing, preparingIcon) => {
    useGeneralSettings.setState({ language });
    const render = () => [<UpdatesPanel />, <UpdateNotice />, <SidebarUpdate />].map(element =>
      renderToStaticMarkup(element));
    view.state.phase = 'downloaded';
    const ready = render();
    view.state = { ...view.state, phase: 'installing', installCheck: 'pending' };
    const pending = render();
    for (const [i, html] of pending.entries()) {
      expect(html).toMatch(/<button[^>]*disabled=""/);
      expect(html.replaceAll(' disabled=""', '')).toBe(ready[i]);
    }
    view.state.installCheck = 'visible';
    const visible = render();
    for (const html of visible) {
      expect(html).toMatch(/<button[^>]*disabled=""/);
      expect(html).toContain('update-spinner');
      expect(html).toContain(checking);
      expect(html).not.toContain(preparing);
    }
    for (const html of visible.slice(0, 2)) expect(html).toContain(summary);
    view.state.installCheck = undefined;
    const installing = render();
    expect(installing[2]).toContain(`aria-label="${preparingIcon}"`);
    for (const html of installing.slice(0, 2)) {
      expect(html).toContain(preparing);
      expect(html).not.toContain(checking);
    }
  });

it.each([
  ['zh-CN', false, '检查更新', '检查中…', '安装前检查更新失败，请重新检查更新。'],
  ['en', true, 'Check for updates', 'Checking…', 'The pre-installation check failed. Check for updates again.'],
] as const)('offers only a fresh check in all three entries after a failed install check in %s',
  (language, autoDownload, check, checking, error) => {
    useGeneralSettings.setState({ language });
    const render = () => [<UpdatesPanel />, <UpdateNotice />, <SidebarUpdate />].map(element =>
      renderToStaticMarkup(element));
    view.state = {
      ...view.state, autoDownload, phase: 'error', retryInstallCheck: true,
      availableVersion: null, error: '安装前检查更新失败，请重新检查更新。',
    };
    for (const [i, html] of render().entries()) {
      expect(html).toContain(i === 2 ? `aria-label="${check}"` : `>${check}</span>`);
      expect(html).not.toMatch(/disabled=""|update-spinner|VoxCue null|VoxCue undefined/);
      if (i !== 2) {
        expect(html.match(/role="alert"/g)).toHaveLength(1);
        expect(html).toContain(error);
      }
    }
    // A previous candidate must not leak back into the action on a later failure.
    view.state.availableVersion = '1.5.4';
    for (const phase of ['checking', 'error'] as const) {
      view.state.phase = phase;
      view.state.error = phase === 'error' ? '检查更新失败，请检查网络连接或稍后重试。' : null;
      for (const html of render()) {
        expect(html).not.toMatch(/1\.5\.4|重启|Restart|>下载更新<|>Download update</);
        expect(html).toContain(phase === 'checking' ? checking : check);
        expect(html.includes('disabled=""')).toBe(phase === 'checking');
        expect(html.includes('update-spinner')).toBe(phase === 'checking');
      }
    }
  });

it('keeps the existing update progress and actions during a source retry', () => {
  const render = () => renderToStaticMarkup(<><SidebarUpdate /><UpdatesPanel /></>);
  view.state.phase = 'downloading';
  view.manualDownloadVersion = view.state.availableVersion;
  for (const percent of [37, 0, 25]) {
    view.state.progress = percent;
    const html = render();
    expect(html).toContain(`正在下载更新 ${percent}%`);
    expect(html.match(/role="progressbar"/g)).toHaveLength(2);
    expect(html).not.toContain('role="alert"');
  }
  view.state.phase = 'downloaded';
  expect(render()).toContain('重启并更新');
  view.state.phase = 'error';
  view.state.error = '更新下载或校验失败，请重试下载。';
  const failed = render();
  expect(failed).toContain('下载更新');
  expect(failed).toContain('role="alert">更新下载或校验失败，请重试下载。');
});

it('uses the outlined settings download and progress controls in a manual update reminder', () => {
  const render = () => renderToStaticMarkup(<UpdateNotice />);
  expect(render()).toContain('发现新版本 1.5.4');
  expect(render()).toMatch(/class="ui-button button-outline"[^>]*>.*下载更新/);
  expect(render()).toContain('aria-label="暂时关闭更新提醒"');
  view.manualDownloadVersion = view.state.availableVersion;
  view.state = { ...view.state, phase: 'downloading', progress: 63 };
  const progress = render();
  expect(progress).toContain('ui-button button-outline download-button');
  expect(progress).toMatch(/role="progressbar"[^>]*aria-valuenow="63"/);
  view.state = { ...view.state, phase: 'downloaded', progress: 100, interviewActive: true };
  expect(render()).toMatch(/<button[^>]*disabled=""[^>]*>.*重启并更新/);
});

it('keeps automatic downloads out of the notice and sidebar while settings still shows progress', () => {
  const render = () => renderToStaticMarkup(<><UpdateNotice /><SidebarUpdate /></>);
  view.state.autoDownload = true;
  expect(render()).toBe('');
  view.state = { ...view.state, phase: 'downloading', progress: 63 };
  view.manualDownloadVersion = view.state.availableVersion;
  expect(render()).toBe('');
  expect(renderToStaticMarkup(<UpdatesPanel />)).toContain('aria-valuenow="63"');
  view.state = { ...view.state, phase: 'downloaded', progress: 100 };
  useGeneralSettings.setState({ language: 'en' });
  expect(render()).toContain('VoxCue 1.5.4 is ready to install');
  expect(render()).toContain('Restart &amp; update');
});
