import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  interviewContextDetail,
  validTelemetryOperationData,
} from '../../electron/contracts/telemetryOperations';
import { ProfileSpeechApiKeys } from '../../electron/application/speechApiKeys';
import { defaultInterviewConfiguration } from '../../src/services/speech';

it('projects interview settings onto fixed categories and never includes profile, hardware or service identifiers', () => {
  const id = randomUUID();
  const privateText = 'private.example.test';
  const config = {
    ...defaultInterviewConfiguration(),
    modelId: privateText,
    knowledgeBaseId: privateText,
    options: {
      sources: ['microphone', 'system'] as ('microphone' | 'system')[],
      microphone: privateText,
    },
    profile: {
      name: privateText,
      jobDescription: privateText,
      background: privateText,
      language: privateText,
    },
  };
  const detail = interviewContextDetail(config, id);
  expect(detail).toEqual({
    type: 'interview_context',
    interviewId: id,
    inputMode: 'remote',
    audioSources: 'both',
    language: 'other',
    knowledgeBase: true,
    autoRecord: false,
    autoAnswer: true,
  });
  expect(validTelemetryOperationData(detail)).toBe(true);
  for (const [language, code] of Object.entries({
    简体中文: 'zh-Hans',
    繁體中文: 'zh-Hant',
    English: 'en',
    日本語: 'ja',
    한국어: 'ko',
    Deutsch: 'de',
    Français: 'fr',
    Español: 'es',
    Português: 'pt',
    Русский: 'ru',
    constructor: 'other',
  })) {
    expect(
      interviewContextDetail({ ...config, profile: { ...config.profile, language } }, id).language,
    ).toBe(code);
  }
  for (const invalid of [
    { ...detail, language: privateText },
    { ...detail, interviewId: privateText },
    { ...detail, name: privateText },
    { type: 'service_configuration', target: privateText, action: 'add', outcome: 'success' },
    {
      type: 'service_configuration',
      target: 'ai_chatgpt',
      action: 'clear_token',
      outcome: 'success',
    },
    { type: 'component_operation', component: 'rag', action: 'download', outcome: privateText },
    {
      type: 'update_operation',
      action: 'download',
      method: 'full_fallback',
      outcome: 'success',
      url: privateText,
    },
    { type: 'update_operation', action: 'install', outcome: 'success' },
  ])
    expect(validTelemetryOperationData(invalid)).toBe(false);
});

it('records one completed validation across retries and keeps an outstanding save bound to its initial owner', async () => {
  const first = { record: vi.fn() },
    second = { record: vi.fn() };
  let owner = first,
    refuse = false;
  const keys = new ProfileSpeechApiKeys(
    {
      list: async () => [],
      read: async () => null,
      save: async () => {},
      remove: async () => {},
      dispose: async () => {},
    },
    {
      captureOperations: () => owner,
      verify: async (access) => {
        owner = second;
        if (refuse || access.model !== 'volc.bigasr.sauc.duration')
          throw Error('synthetic credential refused');
      },
    },
  );
  const configure = () =>
    keys.configure(
      'volcengine',
      async () => 'synthetic-key',
      () => {},
      new AbortController().signal,
    );
  expect(await configure()).toBe(true);
  const expected = { type: 'service_configuration', target: 'speech_volcengine' };
  expect(first.record.mock.calls.flat()).toEqual([
    { ...expected, action: 'validate', outcome: 'success' },
    { ...expected, action: 'configure', outcome: 'success' },
  ]);
  expect(second.record).not.toHaveBeenCalled();
  refuse = true;
  expect(await configure()).toHaveProperty('inputError');
  await keys.remove('volcengine');
  expect(second.record.mock.calls.flat()).toEqual([
    { ...expected, action: 'validate', outcome: 'failure' },
    { ...expected, action: 'remove', outcome: 'success' },
  ]);
  expect(
    [...first.record.mock.calls, ...second.record.mock.calls].every(([event]) =>
      validTelemetryOperationData(event),
    ),
  ).toBe(true);
});

it('signals a speech selection once after successful storage, with only the fixed target', async () => {
  vi.resetModules();
  const telemetrySignal = vi.fn(async () => {});
  const setItem = vi.fn();
  vi.stubGlobal('window', { desktop: { telemetrySignal } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem });
  try {
    const { useInterviewSettings } = await import('../../src/stores/interviewSettings');
    const { configuration, update } = useInterviewSettings.getState();
    const select = (id: string) =>
      update({
        ...configuration,
        options: { ...configuration.options, speechModel: 'server', speechServer: id },
      });
    select('private-server-1');
    select('private-server-1');
    select('private-server-2');
    setItem.mockImplementationOnce(() => {
      throw Error('storage full');
    });
    update(configuration);
    expect(useInterviewSettings.getState().error).toBeTruthy();
    update(configuration);
    expect(telemetrySignal.mock.calls.flat()).toEqual(
      ['enable', 'select', 'disable'].map((action) => ({
        type: 'speech_service_selection',
        target: 'speech_server',
        action,
      })),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
