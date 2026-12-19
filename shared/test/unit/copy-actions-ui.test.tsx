import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatMessageActions } from '../../src/components/ChatMessageActions';
import { FloatingAnswer } from '../../src/components/FloatingAnswer';
import { useGeneralSettings } from '../../src/stores/generalSettings';

beforeEach(() => {
  vi.stubGlobal('window', { desktop: { platform: 'windows' } });
  useGeneralSettings.setState({ language: 'zh-CN' });
});
afterEach(() => vi.unstubAllGlobals());

it.each(['user', 'assistant'] as const)('keeps the %s copy action icon-only and named before and after copying', role => {
  for (const copied of [null, true, false]) {
    const html = renderToStaticMarkup(<ChatMessageActions
      message={{ id: 'synthetic-copy', role, content: '合成复制内容', changes: {}, status: 'completed', mode: 'live' }}
      copied={copied} onCopy={vi.fn()} />);
    expect(html).not.toContain('复制失败，请选择文字后复制。');
    const button = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0];
    expect(button).toBeDefined();
    expect(button).toContain('button-icon chat-copy');
    expect(button).toContain(`aria-label="${copied === false ? '复制失败' : copied ? '已复制' : '复制'}"`);
    expect(button).toContain('data-ui-icon="true"');
    expect(button?.replace(/<[^>]+>/g, '')).toBe('');
    expect(button).not.toContain('title=');
  }
});

const answer = { id: 'synthetic-answer', question: '合成问题', content: '合成回答', status: 'completed' as const };
const floating = (ok?: boolean, content = answer.content) => renderToStaticMarkup(<FloatingAnswer
  answer={answer} copyResult={ok === undefined ? null : { ok, content }} pending={false} retryDisabled={false}
  latestFailure={false} onCopy={vi.fn()} onRetry={vi.fn()} />);

it('announces successful floating-answer copying without adding visible feedback below the answer', () => {
  const html = floating(true);
  expect(html).toContain('aria-label="复制面试回答"');
  expect(html).toContain('<span class="sr-only" role="status">已复制回答</span>');
  expect(html).not.toContain('floating-answer-copy-feedback');
  expect(floating()).not.toContain('已复制回答');
});

it('shows a distinct failure icon and announces the failure without inserting a visible row', () => {
  const html = floating(false);
  expect(html).not.toContain('floating-answer-copy-feedback');
  expect(html).toContain('<span class="sr-only" role="status">复制失败</span>');
  expect(html).not.toContain('已复制回答');
  const button = (markup: string) => markup.match(/<button\b[^>]*aria-label="复制面试回答"[^>]*>[\s\S]*?<\/button>/)?.[0];
  expect(button(html)).not.toBe(button(floating()));
  expect(button(html)).not.toBe(button(floating(true)));
  expect(floating(false, '合成')).toBe(floating(false));
  expect(floating(true, '合成')).toBe(floating());
  expect(floating(true, '尚未完整的旧内容')).toBe(floating());
  expect(floating(false, '尚未完整的旧内容')).toBe(floating());
});
