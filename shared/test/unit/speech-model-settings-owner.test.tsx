import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import type { SelfHostedServer, SelfHostedServerList } from '../../electron/contracts/selfHostedServers';
import type { SpeechOptions } from '../../electron/contracts/speech';
import { selfHostedServers } from '../../src/services/selfHostedServers';
import { useGeneralSettings } from '../../src/stores/generalSettings';

const view = vi.hoisted(() => ({
  server: undefined as SelfHostedServer | undefined,
  effects: [] as Array<() => void | (() => void)>,
  choices: [] as Array<{ label: string; options: Array<{ value: string; label: string }> }>,
}));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useState: () => [view.server, (value: SelfHostedServer | undefined) => { view.server = value; }],
  useEffect: (effect: () => void | (() => void)) => { view.effects.push(effect); },
}));
vi.mock('../../src/stores/components', () => ({ useComponentReady: () => true }));
vi.mock('../../src/components/useSpeechHardware', () => ({ useSpeechHardware: () => ({ cuda: true }) }));
vi.mock('../../src/components/InterviewReveal', () => ({ InterviewReveal: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('../../src/components/ui/choice-menu', () => ({ ChoiceMenu: (props: (typeof view.choices)[number]) => {
  view.choices.push(props); return <span>{props.options.map(option => option.label).join('|')}</span>;
} }));
import { SpeechModelSettings } from '../../src/components/SpeechModelSettings';

const options = (id: string): SpeechOptions => ({ sources: ['system'], speechModel: 'server', speechServer: id });
const server = (id: string, kind: 'speech' | 'model' = 'speech'): SelfHostedServer => ({
  id, kind, name: '合成服务器-' + id, url: 'https://synthetic.example.test/v1', hasToken: false,
  ...(kind === 'speech' ? { protocol: 'streaming' } : {}),
});
const result = (...servers: SelfHostedServer[]): SelfHostedServerList => ({ selected: null, servers });
const settle = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
function render(id: string) {
  view.effects = []; view.choices = [];
  return renderToStaticMarkup(<SpeechModelSettings options={options(id)} onChange={vi.fn()} />);
}
beforeEach(() => {
  view.server = undefined; view.effects = []; view.choices = [];
  useGeneralSettings.setState({ language: 'zh-CN' });
});
afterEach(() => vi.restoreAllMocks());

it('does not reuse an old server name or recognizer while the next lookup is pending or failed', async () => {
  vi.spyOn(selfHostedServers, 'list').mockResolvedValueOnce(result(server('a')))
    .mockRejectedValueOnce(Error('Synthetic metadata failure'));
  render('a');
  const cleanup = view.effects[0]();
  await settle();
  expect(render('a')).toContain('FunASR · 合成服务器-a');
  expect(render('b')).not.toContain('合成服务器-a');
  expect(view.choices[0].options.at(-1)).toEqual({ value: 'server', label: '自建服务器' });
  if (typeof cleanup === 'function') cleanup();
  view.effects[0]();
  await settle();
  const html = render('b');
  expect(html).toContain('音频将发送至 自建服务器 识别。');
  expect(html).not.toMatch(/合成服务器-a|FunASR|whisper-1/);
});

it('ignores a late lookup after a newer server selection has loaded', async () => {
  const old = Promise.withResolvers<SelfHostedServerList>();
  vi.spyOn(selfHostedServers, 'list').mockReturnValueOnce(old.promise).mockResolvedValueOnce(result(server('b')));
  render('a'); const cleanup = view.effects[0]();
  render('b'); if (typeof cleanup === 'function') cleanup();
  view.effects[0](); await settle();
  expect(render('b')).toContain('FunASR · 合成服务器-b');
  old.resolve(result(server('a'))); await settle();
  expect(render('b')).toContain('FunASR · 合成服务器-b');
  expect(render('b')).not.toContain('合成服务器-a');
});

it('does not display metadata for a model server with the same id', async () => {
  vi.spyOn(selfHostedServers, 'list').mockResolvedValue(result(server('a', 'model')));
  render('a'); view.effects[0](); await settle();
  const html = render('a');
  expect(html).not.toMatch(/合成服务器-a|whisper-1/);
  expect(view.choices[0].options.at(-1)).toEqual({ value: 'server', label: '自建服务器' });
});
