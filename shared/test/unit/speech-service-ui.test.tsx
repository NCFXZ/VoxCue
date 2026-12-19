import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComponentState } from '../../electron/contracts/components';
import { localSpeechOptions } from '../../electron/contracts/speechSettings';
import { defaultSpeechApiModel, speechApiProviderIds } from '../../electron/contracts/speechApi';
import { SpeechApiProviderSettings, SpeechApiUsageValues, SpeechServicePanel } from '../../src/components/SpeechServicePanel';
import { SpeechModelSettings } from '../../src/components/SpeechModelSettings';
import { speechApiKeys } from '../../src/services/speechApiKeys';
import { SelfHostedServerDialog } from '../../src/components/SelfHostedServerDialog';
import { useGeneralSettings } from '../../src/stores/generalSettings';
import { useInterviewSettings } from '../../src/stores/interviewSettings';
import type { ServerUse } from '../../src/components/SelfHostedServerPanel';

const serverPanels = vi.hoisted(() => [] as ServerUse[]);
const confirmations = vi.hoisted(() => [] as Array<{ target: string; revision: unknown }>);
vi.mock('../../src/components/ui/confirm-delete-button', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/components/ui/confirm-delete-button')>();
  return { ...original, ConfirmDeleteButton: (props: Parameters<typeof original.ConfirmDeleteButton>[0]) => {
    confirmations.push(props); return <original.ConfirmDeleteButton {...props} />;
  } };
});
const choices = vi.hoisted(() => [] as Array<{ label: string; value: string; options: { value: string; label: string }[]; onChange(value: string): void }>);
vi.mock('../../src/components/ui/choice-menu', () => ({
  ChoiceMenu: (props: (typeof choices)[number]) => { choices.push(props); return <span>{props.options.map(item => item.label).join('|')}</span>; },
}));
vi.mock('../../src/components/SelfHostedServerPanel', () => ({
  SelfHostedServerPanel: ({ use }: { use: ServerUse }) => { serverPanels.push(use); return null; },
}));
vi.mock('../../src/stores/interviewSettings', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/stores/interviewSettings')>();
  return { ...original, useInterviewSettings: Object.assign(
    () => original.useInterviewSettings.getState(), original.useInterviewSettings,
  ) };
});

beforeEach(() => {
  choices.length = 0;
  confirmations.length = 0;
  useGeneralSettings.setState({ language: 'zh-CN' });
  vi.stubGlobal('window', { desktop: { platform: 'windows' } });
});
afterEach(() => vi.unstubAllGlobals());

it.each(speechApiProviderIds)('keeps %s key management in the existing expandable API detail row', provider => {
  for (const saved of [false, true]) {
    const html = renderToStaticMarkup(<SpeechApiProviderSettings provider={provider} saved={saved} known active={false}
      expanded onExpand={vi.fn()} onSaved={vi.fn()} enable={vi.fn()} disable={vi.fn()} />);
    expect(html).toContain(`aria-expanded="true" aria-controls="speech-api-settings-${provider}"`);
    expect(html).toContain('class="api-service-details"');
    expect(html).toContain('class="api-detail-row"');
    expect(html).toContain(saved ? '更换密钥' : '输入 API 密钥');
    const keyAction = [...html.matchAll(/<button\b[^>]*class="api-text-action"[^>]*>[\s\S]*?<\/button>/g)]
      .find(([button]) => button.includes(saved ? '更换密钥' : '输入 API 密钥'))?.[0];
    expect(keyAction).toMatch(/<svg\b[^>]*style="width:14px;height:14px;/);
    expect(html).toContain('获取密钥');
    expect(html).toContain('官方账单');
    expect(html.includes('•••• ••••')).toBe(saved);
    expect(html).not.toMatch(/<(?:input|textarea)\b|contenteditable=/i);
    expect(html).not.toContain('账户余额');
    expect(html).not.toContain('使用新版控制台');
    expect(html.includes('class="api-usage account-quota"')).toBe(saved);
    if (saved) {
      expect(html).toContain('本机请求');
      expect(html).toContain('识别时长');
      expect(html.indexOf('class="api-usage account-quota"')).toBeLessThan(html.indexOf('class="api-detail-row"'));
    }
    expect(html.includes('服务地域')).toBe(provider === 'aliyun');
  }
});

it.each(['zh-CN', 'en'] as const)('reuses the two usage columns and preserves empty/loading states in %s', language => {
  useGeneralSettings.setState({ language });
  const html = renderToStaticMarkup(<SpeechApiUsageValues usage={{ requests: 1234, audioMs: 3_723_999 }} />);
  expect(html.match(/class="api-usage-line"/g)).toHaveLength(2);
  expect(html).toContain(language === 'zh-CN' ? '本机请求' : 'Local requests');
  expect(html).toContain(language === 'zh-CN' ? '识别时长' : 'Recognition time');
  expect(html).toContain('1,234');
  expect(html).toContain('01:02:03');
  expect(html).not.toMatch(/token|账户余额|Account balance/);
  const zero = renderToStaticMarkup(<SpeechApiUsageValues usage={{ requests: 0, audioMs: 0 }} />);
  expect(zero).toContain('<dd>0</dd>');
  expect(zero).toContain('00:00:00');
  for (const text of ['读取中…', '暂不可用']) {
    const pending = renderToStaticMarkup(<SpeechApiUsageValues usage={text} />);
    expect(pending.match(new RegExp('<dd>' + text + '</dd>', 'g'))).toHaveLength(2);
    expect(pending).not.toContain('<dd>0</dd>');
  }
});

it('limits Ali speech models to the selected region and removes the region when returning to a local model', () => {
  const onChange = vi.fn();
  for (const region of ['beijing', 'singapore'] as const) {
    choices.length = 0;
    const html = renderToStaticMarkup(<SpeechModelSettings options={{ sources: ['system'], speechModel: 'api',
      speechProvider: 'aliyun', speechApiRegion: region, speechApiModel: 'fun-asr-realtime' }} onChange={onChange} />);
    const models = choices.find(item => item.label === '语音识别模型')!;
    expect(models.options.filter(item => item.value.startsWith('api:')).map(item => item.value)).toEqual(
      region === 'beijing' ? ['api:fun-asr-realtime', 'api:paraformer-realtime-v2'] : ['api:fun-asr-realtime'],
    );
    expect(html).toContain(region === 'beijing' ? '北京' : '新加坡');
    models.onChange('paraformer');
    expect(onChange.mock.lastCall![0]).toEqual({ sources: ['system'], speechModel: 'paraformer', inferenceDevice: 'cpu' });
  }
});

it('keeps the selected Ali region explicit on the existing region control', () => {
  const onRegion = vi.fn();
  renderToStaticMarkup(<SpeechApiProviderSettings provider="aliyun" region="singapore" known saved active={false}
    expanded onExpand={vi.fn()} onSaved={vi.fn()} onRegion={onRegion} enable={vi.fn()} disable={vi.fn()} />);
  const menu = choices.find(item => item.label === '服务地域')!;
  expect(menu.value).toBe('singapore');
  expect(menu.options).toEqual([{ value: 'beijing', label: '北京' }, { value: 'singapore', label: '新加坡' }]);
  menu.onChange('beijing');
  expect(onRegion).toHaveBeenCalledWith('beijing');
});

it('invalidates a pending key removal when switching between two configured Ali regions', () => {
  for (const region of ['beijing', 'singapore'] as const) renderToStaticMarkup(
    <SpeechApiProviderSettings provider="aliyun" region={region} known saved active={false}
      expanded onExpand={vi.fn()} onSaved={vi.fn()} enable={vi.fn()} disable={vi.fn()} />,
  );
  expect(confirmations).toHaveLength(2);
  expect(confirmations[0].target).toBe(confirmations[1].target);
  expect(confirmations[0].revision).not.toBe(confirmations[1].revision);
});

it('forwards the region only through the controlled speech key and usage interfaces', async () => {
  const api = { list: vi.fn(async () => []), configure: vi.fn(async () => true), remove: vi.fn(async () => {}),
    open: vi.fn(async () => {}), usage: vi.fn(async () => ({ requests: 2, audioMs: 1000 })) };
  vi.stubGlobal('window', { desktop: { speechKeys: api } });
  const field = { x: 0, y: 0, width: 200, height: 36, dark: false };
  await speechApiKeys.list('singapore');
  await speechApiKeys.configure('aliyun', 'synthetic', field, 'singapore');
  await speechApiKeys.remove('aliyun', 'singapore');
  await speechApiKeys.open('aliyun', 'billing', 'singapore');
  await expect(speechApiKeys.usage('aliyun', 'singapore')).resolves.toEqual({ requests: 2, audioMs: 1000 });
  expect(api.list).toHaveBeenCalledWith('singapore');
  expect(api.configure).toHaveBeenCalledWith('aliyun', 'synthetic', field, 'singapore');
  expect(api.remove).toHaveBeenCalledWith('aliyun', 'singapore');
  expect(api.open).toHaveBeenCalledWith('aliyun', 'billing', 'singapore');
  expect(api.usage).toHaveBeenCalledWith('aliyun', 'singapore');
});

it('persists inactive Ali region preferences independently and commits a region with its active configuration', () => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { setItem });
  const original = useInterviewSettings.getState();
  try {
    const local = { ...original.configuration, options: { sources: ['system' as const], speechModel: 'paraformer' as const } };
    useInterviewSettings.setState({ configuration: local, aliyunRegion: 'beijing' });
    useInterviewSettings.getState().setAliyunRegion('singapore');
    expect(useInterviewSettings.getState().configuration).toEqual(local);
    expect(JSON.parse(setItem.mock.lastCall![1]).aliyunRegion).toBe('singapore');
    const active = { ...local, options: { ...local.options, speechModel: 'api' as const, speechProvider: 'aliyun' as const,
      speechApiModel: 'fun-asr-realtime', speechApiRegion: 'singapore' as const } };
    useInterviewSettings.getState().update(active);
    expect(JSON.parse(setItem.mock.lastCall![1])).toMatchObject({ aliyunRegion: 'singapore', speechApiRegion: 'singapore' });
    setItem.mockImplementationOnce(() => { throw Error('synthetic storage full'); });
    useInterviewSettings.getState().update(local, 'beijing');
    expect(useInterviewSettings.getState().configuration).toEqual(active);
    expect(useInterviewSettings.getState().aliyunRegion).toBe('singapore');
  } finally { useInterviewSettings.setState(original); }
});

it('opens server dialogs with the name field first and concise bilingual protocol hints', () => {
  for (const language of ['zh-CN', 'en'] as const) {
    useGeneralSettings.setState({ language });
    const html = renderToStaticMarkup(<SelfHostedServerDialog kind="speech" onFinish={vi.fn()} />);
    expect(html).toMatch(/<input[^>]*data-autofocus=""/);
    expect(html).toContain(language === 'zh-CN' ? '通过 FunASR 接口实时转写。' : 'Transcribes speech in real time through a FunASR API.');
    expect(html).toContain(language === 'zh-CN' ? 'placeholder="wss://主机:10095"' : 'placeholder="wss://host:10095"');
    expect(html).not.toContain('边说边出字');
    const model = renderToStaticMarkup(<SelfHostedServerDialog kind="model" onFinish={vi.fn()} />);
    expect(model).toContain(language === 'zh-CN' ? 'placeholder="https://主机:端口/v1"' : 'placeholder="https://host:port/v1"');
  }
});

it.each(['zh-CN', 'en'] as const)('shows the protocol-specific transport warning in the speech server form in %s', language => {
  useGeneralSettings.setState({ language });
  const ws = language === 'zh-CN' ? '当前 WebSocket 连接未加密，音频将以明文传输'
    : 'This WebSocket connection is unencrypted. Audio will be sent in plaintext.';
  const http = language === 'zh-CN' ? '未使用 HTTPS，同一网络中的他人可能看到内容。'
    : 'Not using HTTPS. Others on the same network may see the content.';
  for (const [protocol, url, warning] of [
    ['streaming', 'ws://speech.example.test:10095', ws],
    ['sentence', 'http://speech.example.test/v1', http],
    ['streaming', 'wss://speech.example.test', null],
    ['sentence', 'https://speech.example.test/v1', null],
    ['streaming', 'ws://127.0.0.1:10095', null],
  ] as const) {
    const server = { id: 'fixture', kind: 'speech' as const, name: 'Test speech', hasToken: false, protocol, url };
    const html = renderToStaticMarkup(<SelfHostedServerDialog kind="speech" server={server} onFinish={vi.fn()} />);
    if (protocol === 'sentence')
      expect(html).toContain(language === 'zh-CN' ? 'placeholder="https://主机:端口/v1"' : 'placeholder="https://host:port/v1"');
    const alerts = [...html.matchAll(/<p\b[^>]*role="alert"[^>]*>[\s\S]*?<span>([^<]+)<\/span>\s*<\/p>/g)];
    expect(alerts.map(match => match[1]), url).toEqual(warning ? [warning] : []);
  }
});

it('returns from a remote service to the installed local recognizer and removes remote selectors', () => {
  const state = (speech: boolean, qwen: boolean): ComponentState => ({ revision: 1, phase: 'ready', error: null,
    items: [
      { id: 'speech', label: '', bytes: 1, received: 0, phase: speech ? 'ready' : 'pending' },
      { id: 'qwen', label: '', bytes: 1, received: 0, phase: qwen ? 'ready' : 'pending' },
    ] });
  const remote = { sources: ['system'] as const, speechModel: 'api' as const, speechProvider: 'openai' as const,
    speechApiModel: defaultSpeechApiModel('openai') };
  const options = { ...remote, sources: [...remote.sources] };
  expect(localSpeechOptions(options, state(false, true))).toEqual({ sources: ['system'], speechModel: 'qwen', inferenceDevice: 'cpu' });
  expect(localSpeechOptions(options, state(true, false))).toEqual({ sources: ['system'], speechModel: 'paraformer', inferenceDevice: 'cpu' });
  expect(localSpeechOptions({ sources: ['microphone'], speechModel: 'qwen', inferenceDevice: 'cuda' }, state(true, true)))
    .toEqual({ sources: ['microphone'], speechModel: 'qwen', inferenceDevice: 'cuda' });
});

it('does not replace a newer speech server choice when an older removal finishes', () => {
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  const original = useInterviewSettings.getState().configuration;
  const id = '11111111-2222-4333-8444-555555555555';
  const other = '22222222-2222-4333-8444-555555555555';
  const configuration = { ...original, options: { sources: ['system' as const], speechModel: 'server' as const, speechServer: id } };
  try {
    useInterviewSettings.setState({ configuration });
    renderToStaticMarkup(<SpeechServicePanel />);
    const pending = serverPanels.at(-1)!;
    useInterviewSettings.setState({ configuration: { ...configuration, options: { ...configuration.options, speechServer: other } } });
    pending.removed!(id);
    expect(useInterviewSettings.getState().configuration.options.speechServer).toBe(other);
    pending.removed!(other);
    expect(useInterviewSettings.getState().configuration.options.speechModel).toBe('paraformer');
    expect(useInterviewSettings.getState().configuration.options).not.toHaveProperty('speechServer');
  } finally {
    useInterviewSettings.setState({ configuration: original });
  }
});

it('refuses a destructive speech removal until a fallback can be saved and restores a rejected choice', async () => {
  const original = useInterviewSettings.getState();
  const configuration = { ...original.configuration, options: { sources: ['system' as const], speechModel: 'server' as const,
    speechServer: '11111111-1111-4111-8111-111111111111' } };
  const setItem = vi.fn().mockImplementationOnce(() => { throw Error('Synthetic storage full'); });
  vi.stubGlobal('localStorage', { setItem });
  try {
    useInterviewSettings.setState({ configuration, error: null });
    renderToStaticMarkup(<SpeechServicePanel />);
    const remove = vi.fn(async () => { throw Error('Synthetic server busy'); });
    const pending = serverPanels.at(-1)!;
    expect(await pending.removeActive!(remove)).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(useInterviewSettings.getState().configuration).toBe(configuration);
    expect(useInterviewSettings.getState().error).toContain('面试设置保存失败');
    await expect(pending.removeActive!(remove)).rejects.toThrow('Synthetic server busy');
    expect(remove).toHaveBeenCalledOnce();
    expect(JSON.parse(setItem.mock.calls[1][1]).speechModel).toBe('paraformer');
    expect(JSON.parse(setItem.mock.calls[2][1]).speechServer).toBe(configuration.options.speechServer);
    expect(useInterviewSettings.getState().configuration).toBe(configuration);
    const operation = Promise.withResolvers<void>();
    const result = pending.removeActive!(() => operation.promise);
    const next = { ...configuration, options: { ...configuration.options, speechServer: '22222222-2222-4222-8222-222222222222' } };
    useInterviewSettings.getState().update(next);
    operation.resolve();
    expect(await result).toBe(true);
    expect(useInterviewSettings.getState().configuration).toBe(next);
    expect(JSON.parse(setItem.mock.lastCall![1]).speechServer).toBe(next.options.speechServer);
  } finally { useInterviewSettings.setState(original); }
});

it('shows a failed speech selection save in the service panel while retaining the previous selection', async () => {
  const original = useInterviewSettings.getState();
  const setItem = vi.fn(() => { throw Error('Synthetic storage full'); });
  vi.stubGlobal('localStorage', { setItem });
  const configuration = { ...original.configuration, options: { sources: ['system' as const], speechModel: 'server' as const,
    speechServer: '11111111-1111-4111-8111-111111111111' } };
  try {
    useInterviewSettings.setState({ configuration, error: null });
    renderToStaticMarkup(<SpeechServicePanel />);
    await serverPanels.at(-1)!.disable();
    expect(useInterviewSettings.getState().configuration).toEqual(configuration);
    const html = renderToStaticMarkup(<SpeechServicePanel />);
    expect(html).toContain('class="settings-error danger-text" role="alert"');
    expect(html).toContain('面试设置保存失败，请检查本地存储空间。');
    setItem.mockImplementation(() => {});
    await serverPanels.at(-1)!.disable();
    expect(useInterviewSettings.getState().configuration.options.speechModel).not.toBe('server');
    expect(useInterviewSettings.getState().error).toBeNull();
    expect(renderToStaticMarkup(<SpeechServicePanel />)).not.toContain('面试设置保存失败，请检查本地存储空间。');
  } finally { useInterviewSettings.setState(original); }
});
