import { afterEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ServerUse } from '../../src/components/SelfHostedServerPanel';
import { AIServicePanel } from '../../src/components/AIServicePanel';
import { useAuth } from '../../src/stores/auth';
import { useChatConnection } from '../../src/stores/chatConnection';
import { useInterviewSettings, watchInterviewModel } from '../../src/stores/interviewSettings';
import { rememberServiceModel, resolveServiceModel } from '../../src/services/serviceModelPreferences';

const rendered = vi.hoisted(() => ({ use: undefined as ServerUse | undefined }));
vi.mock('../../src/stores/auth', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/stores/auth')>();
  return { ...actual, useAuth: Object.assign(() => actual.useAuth.getState(), actual.useAuth) };
});
vi.mock('../../src/components/SelfHostedServerPanel', () => ({
  SelfHostedServerPanel: ({ use }: { use: ServerUse }) => { rendered.use = use; return null; },
}));
afterEach(() => {
  useAuth.setState({ session: null, waiting: false, loading: false });
  useChatConnection.setState({ live: false, service: null, models: [], loading: false });
  vi.unstubAllGlobals();
});
const id = '11111111-1111-4111-8111-111111111111';
const model = (id: string) => ({ id, label: id, description: '' });
function fixture() {
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  const session = (name: string) => ({ mode: 'self-hosted' as const, user: { id, name, email: '' }, expiresAt: null });
  const authSession = vi.fn(async () => session('Edited server'));
  const chatModels = vi.fn(async () => ({ ok: true, models: [model('new-model')] }));
  vi.stubGlobal('window', Object.assign(new EventTarget(), { desktop: {
    platform: 'windows', authSession, chatModels,
    accountConnections: async () => [], chatAccountUsage: async () => ({ ok: true, usage: null }),
  } }));
  useAuth.setState({ session: session('Original'), resolved: true, startupChecked: true,
    waiting: false, loading: false, accounts: [], accountsLoaded: true });
  useChatConnection.setState({ live: true, service: 'self-hosted', models: [model('old-model')], loading: false });
  rememberServiceModel('chat', 'self-hosted', { modelId: 'old-model', effort: 'auto' });
  rememberServiceModel('interview', 'self-hosted', { modelId: 'old-model', effort: 'auto' });
  useInterviewSettings.getState().update({ ...useInterviewSettings.getState().configuration,
    mode: 'local', aiEnabled: true, modelId: 'old-model', effort: 'auto' });
  renderToStaticMarkup(<AIServicePanel />);
  return { authSession, chatModels };
}

it('refreshes the selected server identity, catalog and both model choices after editing it', async () => {
  const { authSession, chatModels } = fixture();
  const stop = watchInterviewModel();
  try {
    await rendered.use!.saved!(id);
    expect(authSession).toHaveBeenCalledWith('self-hosted');
    expect(chatModels).toHaveBeenCalledOnce();
    expect(useAuth.getState().session?.user.name).toBe('Edited server');
    expect(useChatConnection.getState().models).toEqual([model('new-model')]);
    expect(useInterviewSettings.getState().configuration.modelId).toBe('new-model');
    expect(resolveServiceModel('chat', 'self-hosted', useChatConnection.getState().models,
      { modelId: 'old-model', effort: 'auto' })).toEqual({ modelId: 'new-model', effort: 'auto' });
  } finally { stop(); }
});

it('does not reconnect for another saved server or when the service has since been disabled', async () => {
  const { authSession, chatModels } = fixture();
  await rendered.use!.saved!('22222222-2222-4222-8222-222222222222');
  useAuth.setState({ session: null });
  await rendered.use!.saved!(id);
  expect(authSession).not.toHaveBeenCalled();
  expect(chatModels).not.toHaveBeenCalled();
});
