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
  for (const copied of [null, 'synthetic-copy']) {
    const html = renderToStaticMarkup(<ChatMessageActions
      message={{ id: 'synthetic-copy', role, content: '合成复制内容', changes: {}, status: 'completed', mode: 'live' }}
      copied={copied} onCopied={vi.fn()} />);
    const button = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/)?.[0];
    expect(button).toBeDefined();
    expect(button).toContain('button-icon chat-copy');
    expect(button).toContain(`aria-label="${copied ? '已复制' : '复制'}"`);
    expect(button).toContain('data-ui-icon="true"');
    expect(button?.replace(/<[^>]+>/g, '')).toBe('');
    expect(button).not.toContain('title=');
  }
});

const answer = { id: 'synthetic-answer', question: '合成问题', content: '合成回答', status: 'completed' as const };
const floating = (copied: boolean, copyError: boolean) => renderToStaticMarkup(<FloatingAnswer
  answer={answer} copied={copied} copyError={copyError} pending={false} retryDisabled={false}
  latestFailure={false} onCopy={vi.fn()} onRetry={vi.fn()} />);

it('announces successful floating-answer copying without adding visible feedback below the answer', () => {
  const html = floating(true, false);
  expect(html).toContain('aria-label="复制面试回答"');
  expect(html).toContain('<span class="sr-only" role="status">已复制回答</span>');
  expect(html).not.toContain('floating-answer-copy-feedback');
  expect(floating(false, false)).not.toContain('已复制回答');
});

it('retains visible floating-answer copy failure feedback after an earlier success', () => {
  const html = floating(true, true);
  expect(html).toContain('class="floating-answer-copy-feedback" role="status"');
  expect(html).toContain('复制失败，请选择文字后复制。');
  expect(html).not.toContain('已复制回答');
});
