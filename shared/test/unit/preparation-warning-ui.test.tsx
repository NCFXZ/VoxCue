import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PreparationMessage } from '../../src/components/PreparationMessage';
import { useGeneralSettings } from '../../src/stores/generalSettings';
import type { ChatMessage } from '../../src/services/preparation';

const profileWarning = '资料提案格式无效，个人信息未修改。';
const message: ChatMessage = { id: 'synthetic-warning', role: 'assistant', content: '已保留的回答正文',
  mode: 'live', provider: 'self-hosted', status: 'completed', profileWarning, changes: {} };
const render = (value: ChatMessage, onServerSettings?: (id: string) => void) => renderToStaticMarkup(<PreparationMessage message={value}
  copied={null} onCopied={vi.fn()} onRetry={vi.fn()} timestamp={1} onServerSettings={onServerSettings} />);
beforeEach(() => {
  vi.stubGlobal('window', { desktop: { platform: 'windows' } });
  useGeneralSettings.setState({ language: 'zh-CN' });
});
afterEach(() => vi.unstubAllGlobals());

it('places a completed profile warning after the answer and before copy/time actions', () => {
  const html = render(message);
  expect(html).toContain('class="message-warning" role="status"');
  expect(html).toContain(profileWarning);
  expect(html.indexOf(message.content)).toBeLessThan(html.indexOf('class="message-warning"'));
  expect(html.indexOf('class="message-warning"')).toBeLessThan(html.indexOf('class="chat-message-actions"'));
  expect(html).not.toContain('class="message-error"');
  expect(html).not.toContain('保存所选');
});

it.each(['failed', 'stopped', 'streaming'] as const)('does not display a profile warning as a substitute for %s state', status => {
  const html = render({ ...message, status, error: status === 'failed' ? '真实请求失败' : undefined });
  expect(html).not.toContain('class="message-warning"');
  expect(html).not.toContain(profileWarning);
  if (status === 'failed') {
    expect(html).toContain('class="message-error" role="alert"');
    expect(html).toContain('真实请求失败');
  }
});

it('offers settings guidance only for the saved self-hosted server attached to this warning', () => {
  const serverId = '11111111-1111-4111-8111-111111111111';
  const provider = { id: 'self-hosted', name: '合成服务器', dataRecipient: 'server.example.test', serverId };
  const html = render({ ...message, provider }, vi.fn());
  expect(html).toContain(profileWarning + '若反复出现，可在<a class="api-text-action" href="#server-settings-' + serverId + '">服务器设置</a>中关闭资料修改提案。');
  expect(html.indexOf('服务器设置')).toBeLessThan(html.indexOf('class="chat-message-actions"'));
  for (const value of [
    { ...message, provider: { ...provider, id: 'openai' } },
    { ...message, provider: { ...provider, serverId: '../other' } },
    { ...message, provider: { ...provider, serverId: undefined } },
    { ...message, provider, profileWarning: undefined },
  ]) expect(render(value, vi.fn())).not.toContain('#server-settings-');
  expect(render({ ...message, provider })).not.toContain('#server-settings-');
  useGeneralSettings.setState({ language: 'en' });
  expect(render({ ...message, provider }, vi.fn())).toContain(
    ' If this keeps happening, turn off profile change proposals in <a class="api-text-action" href="#server-settings-' + serverId + '">server settings</a>.');
});
