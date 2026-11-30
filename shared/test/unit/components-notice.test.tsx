import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ComponentState } from '../../electron/contracts/components';
import { useGeneralSettings } from '../../src/stores/generalSettings';
import { componentSettingsTargets } from '../../src/services/componentSettingsTargets';
import { useComponents } from '../../src/stores/components';
import { ComponentsNotice } from '../../src/components/ComponentsNotice';
// Static markup uses the current renderer store snapshot, just as a mounted page does.
vi.mock('../../src/stores/components', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/stores/components')>();
  return { ...original, useComponents: Object.assign(
    <T,>(select: (store: ReturnType<typeof original.useComponents.getState>) => T) => select(original.useComponents.getState()),
    original.useComponents,
  ) };
});
beforeEach(() => {
  useGeneralSettings.setState({ language: 'zh-CN' });
  useComponents.setState(useComponents.getInitialState());
  vi.stubGlobal('window', { desktop: { components() {} } });
});
afterEach(() => vi.unstubAllGlobals());
function checked(snapshot: ComponentState) {
  useComponents.setState({ state: snapshot, checkedState: snapshot });
}
function state(speech: boolean, qwen: boolean, rag = true): ComponentState {
  return {
    revision: 1,
    phase: 'needed',
    error: null,
    items: [
      {
        id: 'speech',
        label: '本地语音模型',
        bytes: 1,
        received: 0,
        phase: speech ? 'ready' : 'pending',
      },
      {
        id: 'qwen',
        label: 'Qwen',
        bytes: 1,
        received: 0,
        optional: true,
        phase: qwen ? 'ready' : 'pending',
      },
      { id: 'rag', label: '知识库模型', bytes: 1, received: 0, phase: rag ? 'ready' : 'pending' },
    ],
  };
}
it('shows only confirmed missing components in the two preparation page notice slots', async () => {
  const homeNotices = () => {
    const html = renderToStaticMarkup(<>
      <ComponentsNotice only="speech" speechOptions={{ sources: ['system'], speechModel: 'paraformer' }} />
      <ComponentsNotice only="rag" />
    </>);
    return [...html.matchAll(/<aside\b[^>]*aria-label="([^"]+)"/g)].map(match => match[1]);
  };
  const status = Promise.withResolvers<ComponentState>();
  let publish!: (snapshot: ComponentState) => void;
  vi.stubGlobal('window', { desktop: {
    components: () => status.promise,
    onComponentEvent(listener: typeof publish) { publish = listener; return () => {}; },
  } });
  const disconnect = useComponents.getState().connect();
  try {
    const initial = { ...state(false, false, false), phase: 'checking' as const };
    publish(initial);
    expect(homeNotices()).toEqual([]);
    const partial = state(true, false, false);
    partial.items[2].phase = 'checking';
    publish({ ...partial, phase: 'checking', revision: 2 });
    expect(homeNotices()).toEqual([]);
    for (const [i, phase] of (['error', 'cancelled'] as const).entries()) {
      publish({ ...initial, phase, revision: 3 + i, error: phase === 'error' ? '检查失败' : null });
      expect(homeNotices()).toEqual([]);
    }
    status.resolve({ ...state(false, false, true), revision: 5 });
    await status.promise;
    expect(homeNotices()).toEqual(['语音组件提示']);
    publish({ ...initial, revision: 6 });
    expect(homeNotices()).toEqual(['语音组件提示']);
    publish({ ...initial, phase: 'error', revision: 7, error: '检查失败' });
    expect(homeNotices()).toEqual(['语音组件提示']);
    publish({ ...state(true, false, false), revision: 8 });
    expect(homeNotices()).toEqual(['知识库组件提示']);
    publish({ ...state(true, false, true), phase: 'ready', revision: 9 });
    expect(homeNotices()).toEqual([]);
  } finally { disconnect(); }
});
it('renders separate speech and knowledge requirements with their available choices', () => {
  const missing = state(false, false, false);
  missing.items[1].optional = false;
  checked(missing);
  const html = renderToStaticMarkup(<ComponentsNotice />);
  expect(html.match(/<aside\b/g)).toHaveLength(2);
  expect(html).toContain('语音识别组件未下载，请下载本机组件，或设置语音 API／自建服务器。');
  expect(html).toContain('知识库检索组件未下载，请在设置中下载或查看进度');
  expect(html).not.toContain('语音识别、知识库检索');
  for (const only of ['speech', 'qwen'] as const) {
    const html = renderToStaticMarkup(<ComponentsNotice only={only} />);
    expect(html).toContain('语音识别尚未就绪');
    expect(html).toContain('语音识别组件未下载，请下载本机组件，或设置语音 API／自建服务器。');
    expect(html).not.toContain('轻量语音识别');
    expect(html).not.toContain('多语言语音识别');
  }
  useGeneralSettings.setState({ language: 'en' });
  expect(renderToStaticMarkup(<ComponentsNotice />)).toContain(
    'Speech recognition components are not downloaded. Download a local component, or configure a speech API or self-hosted server.',
  );
  for (const only of ['speech', 'qwen'] as const) {
    const html = renderToStaticMarkup(<ComponentsNotice only={only} />);
    expect(html).toContain('Speech recognition is not ready');
    expect(html).toContain(
      'Speech recognition components are not downloaded. Download a local component, or configure a speech API or self-hosted server.',
    );
    expect(html).not.toContain('Lightweight speech recognition');
    expect(html).not.toContain('Multilingual speech recognition');
  }
});
it.each(['api', 'server'] as const)('does not require local speech components for selected %s recognition', speechModel => {
  checked(state(false, false, false));
  const html = renderToStaticMarkup(<ComponentsNotice speechOptions={{ sources: ['system'], speechModel }} />);
  expect(html.match(/<aside\b/g)).toHaveLength(1);
  expect(html).toContain('知识库组件提示');
  expect(html).not.toContain('语音组件提示');
  expect(html).not.toContain('语音识别组件未下载');
  checked(state(false, false, true));
  expect(renderToStaticMarkup(<ComponentsNotice speechOptions={{ sources: ['system'], speechModel }} />)).toBe('');
});
it('routes the two requirements independently and keeps performance settings separate', () => {
  checked(state(false, false, false));
  const onSettings = vi.fn(), onSpeechSettings = vi.fn(), onPerformanceSettings = vi.fn();
  const notices = ComponentsNotice({ onSettings, onSpeechSettings, onPerformanceSettings })!.props.children;
  notices[0].props.onSettings();
  expect(onSpeechSettings).toHaveBeenCalledOnce();
  expect(onSettings).not.toHaveBeenCalled();
  notices[1].props.onSettings();
  expect(onSettings).toHaveBeenCalledExactlyOnceWith({ required: ['rag'] });
  checked(state(false, true));
  const performance = ComponentsNotice({ only: 'speech', onSettings, onSpeechSettings, onPerformanceSettings,
    speechOptions: { sources: ['system'], speechModel: 'qwen', inferenceDevice: 'cpu' } });
  performance!.props.children[0].props.onSettings();
  expect(onPerformanceSettings).toHaveBeenCalledOnce();
});
it('chooses only missing, listed speech alternatives and preserves explicit targets', () => {
  const missing = state(false, false, false);
  const general = { required: ['speech', 'rag'] as const, anySpeech: true };
  const qwen = { required: ['qwen'] as const };
  expect(componentSettingsTargets(missing, general)).toEqual(['speech', 'qwen', 'rag']);
  expect(componentSettingsTargets(missing, qwen)).toEqual(['qwen']);
  expect(componentSettingsTargets(missing, { required: ['rag'] })).toEqual(['rag']);
  expect(componentSettingsTargets(state(true, false), qwen)).toEqual(['qwen']);
  expect(componentSettingsTargets(state(false, true, false), general)).toEqual(['rag']);
  const old = { ...missing, items: missing.items.filter((item) => item.id !== 'qwen') };
  expect(componentSettingsTargets(old, { required: ['qwen', 'rag'], anySpeech: true })).toEqual(['speech', 'rag']);
  expect(componentSettingsTargets(old, qwen)).toEqual([]);
  expect(componentSettingsTargets(null, general)).toBeUndefined();
  expect(componentSettingsTargets({ ...missing, phase: 'checking' }, general)).toBeUndefined();
  expect(componentSettingsTargets(state(true, true), general)).toEqual([]);
});
it.each([
  [true, false],
  [false, true],
  [true, true],
])('任意语音模型就绪(%s/%s)不显示缺模型提示', (speech, qwen) => {
  checked(state(speech, qwen));
  expect(renderToStaticMarkup(<ComponentsNotice />)).toBe('');
});
it('都未下载时显示缺失语音模型，Qwen/CPU已就绪时只显示性能提示', () => {
  checked(state(false, false));
  expect(renderToStaticMarkup(<ComponentsNotice />)).toContain('语音识别组件未下载');
  checked(state(false, true));
  const html = renderToStaticMarkup(
    <ComponentsNotice
      speechOptions={{ sources: ['system'], speechModel: 'qwen', inferenceDevice: 'cpu' }}
    />,
  );
  expect(html).toContain('语音推理性能提示');
  expect(html).toContain('多语言语音识别性能受限');
  expect(html).toContain('明显延迟');
  expect(html).not.toContain('尚未就绪');
  expect(html).not.toContain('组件未下载');
});
it('Paraformer/CPU与Qwen/Metal不显示CPU性能提示，知识库缺失单独保留', () => {
  checked(state(true, true));
  for (const options of [
    {
      sources: ['system'] as ['system'],
      speechModel: 'paraformer' as const,
      inferenceDevice: 'cpu' as const,
    },
    {
      sources: ['system'] as ['system'],
      speechModel: 'qwen' as const,
      inferenceDevice: 'metal' as const,
    },
  ])
    expect(renderToStaticMarkup(<ComponentsNotice speechOptions={options} />)).toBe('');
  checked(state(false, true, false));
  const html = renderToStaticMarkup(<ComponentsNotice />);
  expect(html).toContain('知识库检索');
  expect(html).not.toContain('语音识别');
  expect(renderToStaticMarkup(<ComponentsNotice only="rag" />)).toContain(
    '知识库检索组件未下载，请在设置中下载或查看进度',
  );
  useGeneralSettings.setState({ language: 'en' });
  expect(renderToStaticMarkup(<ComponentsNotice only="rag" />)).toContain(
    'Not downloaded: Knowledge retrieval. Download components or check progress in Settings.',
  );
});
