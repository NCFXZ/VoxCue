import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SpeechOptions } from '../../electron/contracts/speech';
import type { SelfHostedServerList } from '../../electron/contracts/selfHostedServers';
import { speechModelLabels } from '../../electron/contracts/speechSettings';
import { speechApiProviders, speechApiProviderIds } from '../../electron/contracts/speechApi';
import { selfHostedServers } from '../../src/services/selfHostedServers';
import { useGeneralSettings } from '../../src/stores/generalSettings';
import { t } from '../../src/i18n';

const state = vi.hoisted(() => ({
  snapshot: undefined as unknown,
  effect: undefined as undefined | (() => void | (() => void)),
  owner: 'synthetic-owner-a', revision: 0, model: 'model-a',
}));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useState: () => [state.snapshot, (next: unknown) => { state.snapshot = next; }],
  useEffect: (effect: () => void | (() => void)) => { state.effect = effect; },
}));
vi.mock('../../src/stores/cloudAccount', () => ({ useCloudAccount: (select: (value: unknown) => unknown) =>
  select({ state: { localMode: false, user: { id: state.owner } }, revision: state.revision }) }));
vi.mock('../../src/stores/auth', () => ({ useAuth: (select: (value: unknown) => unknown) =>
  select({ session: { mode: 'self-hosted', user: { id: state.model } } }) }));
import { interviewSpeechSummary, useInterviewServiceSummary } from '../../src/components/useInterviewServiceSummary';

const options = (id = 'speech-a'): SpeechOptions => ({ sources: ['system'], speechModel: 'server', speechServer: id });
const names = (model = 'model-a', speech = 'speech-a', suffix = ''): SelfHostedServerList => ({ selected: model, servers: [
  { id: model, kind: 'model', name: '回答服务器' + suffix, url: 'https://private.example.test/v1', hasToken: true },
  { id: speech, kind: 'speech', name: '语音服务器' + suffix, url: 'ws://private.example.test', protocol: 'streaming', hasToken: true },
] });
const settle = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
beforeEach(() => {
  Object.assign(state, { snapshot: undefined, effect: undefined, owner: 'synthetic-owner-a', revision: 0, model: 'model-a' });
  useGeneralSettings.setState({ language: 'zh-CN' });
});
afterEach(() => vi.restoreAllMocks());

it.each(['zh-CN', 'en'] as const)('uses one provider API suffix and no inference device for cloud recognition in %s', language => {
  useGeneralSettings.setState({ language });
  for (const provider of speechApiProviderIds) {
    const summary = interviewSpeechSummary({ sources: ['system'], speechModel: 'api', speechProvider: provider,
      inferenceDevice: 'cuda' });
    expect(summary).toEqual({ label: t(speechApiProviders[provider].name).replace(/ API$/, '') + ' API' });
    expect(summary.label).not.toContain('API API');
    expect(summary.device).toBeUndefined();
  }
});

it('preserves local recognizer labels and their effective devices', () => {
  expect(interviewSpeechSummary({ sources: ['system'] })).toEqual({ label: speechModelLabels.paraformer, device: 'CPU' });
  for (const [inferenceDevice, device] of [['cpu', 'CPU'], ['cuda', 'CUDA'], ['metal', 'Metal']] as const)
    expect(interviewSpeechSummary({ sources: ['system'], speechModel: 'qwen', inferenceDevice }))
      .toEqual({ label: speechModelLabels.qwen, device });
});

it('matches a speech server by UUID and kind, with the original generic label as fallback', () => {
  const list = names().servers;
  expect(interviewSpeechSummary(options(), list)).toEqual({ label: '语音服务器' });
  expect(interviewSpeechSummary(options('model-a'), list)).toEqual({ label: '自建服务器' });
  expect(interviewSpeechSummary(options('removed'), list)).toEqual({ label: '自建服务器' });
  expect(interviewSpeechSummary(options())).toEqual({ label: '自建服务器' });
});

it('loads public names only for the open summary and keeps private addresses out of display state', async () => {
  const list = vi.spyOn(selfHostedServers, 'list').mockResolvedValue(names());
  useInterviewServiceSummary(false, true, options());
  state.effect!();
  expect(list).not.toHaveBeenCalled();
  expect(useInterviewServiceSummary(true, true, options())).toMatchObject({ modelServerName: '自建服务器' });
  state.effect!();
  await settle();
  const summary = useInterviewServiceSummary(true, true, options());
  expect(summary).toEqual({ modelServerName: '回答服务器', speech: { label: '语音服务器' } });
  expect(JSON.stringify(state.snapshot)).not.toMatch(/private\.example|hasToken|token|url/);
  expect(list).toHaveBeenCalledOnce();
});

it.each(['speech selection', 'model selection', 'account owner', 'profile revision'] as const)(
  'ignores an older response after changing the %s', async change => {
    const old = Promise.withResolvers<SelfHostedServerList>(), current = Promise.withResolvers<SelfHostedServerList>();
    vi.spyOn(selfHostedServers, 'list').mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    let speech = 'speech-a';
    useInterviewServiceSummary(true, true, options(speech));
    const cleanup = state.effect!();
    if (change === 'speech selection') speech = 'speech-b';
    if (change === 'model selection') state.model = 'model-b';
    if (change === 'account owner') state.owner = 'synthetic-owner-b';
    if (change === 'profile revision') state.revision++;
    expect(useInterviewServiceSummary(true, true, options(speech))).toEqual({
      modelServerName: '自建服务器', speech: { label: '自建服务器' },
    });
    if (typeof cleanup === 'function') cleanup();
    state.effect!();
    current.resolve(names(state.model, speech, '（新）'));
    await settle();
    old.resolve(names());
    await settle();
    expect(useInterviewServiceSummary(true, true, options(speech))).toEqual({
      modelServerName: '回答服务器（新）', speech: { label: '语音服务器（新）' },
    });
  },
);

it('does not show an already loaded name during the render before selection cleanup runs', async () => {
  vi.spyOn(selfHostedServers, 'list').mockResolvedValue(names());
  useInterviewServiceSummary(true, true, options());
  state.effect!();
  await settle();
  expect(useInterviewServiceSummary(true, true, options()).speech.label).toBe('语音服务器');
  expect(useInterviewServiceSummary(true, true, options('speech-b')).speech.label).toBe('自建服务器');
});

it('falls back on missing records or failed metadata and ignores a result after the summary closes', async () => {
  const pending = Promise.withResolvers<SelfHostedServerList>();
  const list = vi.spyOn(selfHostedServers, 'list').mockReturnValueOnce(pending.promise)
    .mockRejectedValueOnce(Error('synthetic unavailable'));
  useInterviewServiceSummary(true, true, options());
  const cleanup = state.effect!();
  useInterviewServiceSummary(false, true, options());
  if (typeof cleanup === 'function') cleanup();
  state.effect!();
  pending.resolve(names());
  await settle();
  expect(state.snapshot).toBeUndefined();
  useInterviewServiceSummary(true, true, options());
  state.effect!();
  await settle();
  expect(useInterviewServiceSummary(true, true, options())).toEqual({
    modelServerName: '自建服务器', speech: { label: '自建服务器' },
  });
  list.mockResolvedValueOnce({ selected: null, servers: [] });
  state.revision++;
  useInterviewServiceSummary(true, true, options());
  state.effect!();
  await settle();
  expect(useInterviewServiceSummary(true, true, options())).toEqual({
    modelServerName: '自建服务器', speech: { label: '自建服务器' },
  });
  expect(list).toHaveBeenCalledTimes(3);
});

it('does not request server metadata for an official service with API or local speech', () => {
  const list = vi.spyOn(selfHostedServers, 'list');
  for (const speechModel of ['api', 'qwen'] as const) {
    useInterviewServiceSummary(true, false, { sources: ['system'], speechModel, speechProvider: 'openai' });
    state.effect!();
  }
  expect(list).not.toHaveBeenCalled();
});
