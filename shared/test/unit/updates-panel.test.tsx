import { beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UpdateState } from '../../electron/contracts/updates';
import { SidebarUpdate } from '../../src/components/SidebarUpdate';
import { UpdatesPanel } from '../../src/components/UpdatesPanel';
import { useGeneralSettings } from '../../src/stores/generalSettings';

const view = vi.hoisted(() => ({ state: {} as UpdateState, run: vi.fn() }));
vi.mock('../../src/stores/updates', () => ({ useUpdates: () => view }));

beforeEach(() => {
  useGeneralSettings.setState({ language: 'zh-CN' });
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

it('keeps the existing update progress and actions during a source retry', () => {
  const render = () => renderToStaticMarkup(<><SidebarUpdate /><UpdatesPanel /></>);
  view.state.phase = 'downloading';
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
