import { useEffect, useState } from 'react';
import type { SpeechOptions } from '../../electron/contracts/speech';
import type { SelfHostedServer } from '../../electron/contracts/selfHostedServers';
import { isSpeechApiProvider, speechApiProviders } from '../../electron/contracts/speechApi';
import { speechModelLabels, speechSelection } from '../../electron/contracts/speechSettings';
import { t } from '../i18n';
import { selfHostedServers } from '../services/selfHostedServers';
import { useAuth } from '../stores/auth';
import { useCloudAccount } from '../stores/cloudAccount';

type ServerName = Pick<SelfHostedServer, 'id' | 'kind' | 'name'>;
const devices = { cpu: 'CPU', cuda: 'CUDA', metal: 'Metal' } as const;

export function interviewSpeechSummary(options: SpeechOptions, servers?: readonly ServerName[]): { label: string; device?: string } {
  const selected = speechSelection(options);
  if (selected.speechModel === 'api') {
    const provider = options.speechProvider;
    return { label: isSpeechApiProvider(provider)
      ? t(speechApiProviders[provider].name).replace(/ API$/, '') + ' API'
      : t(speechModelLabels.api) };
  }
  if (selected.speechModel === 'server') return {
    label: servers?.find(server => server.kind === 'speech' && server.id === selected.speechServer)?.name
      ?? t(speechModelLabels.server),
  };
  return { label: t(speechModelLabels[selected.speechModel]), device: devices[selected.inferenceDevice] };
}

/** Display metadata only. A changed profile or selection cannot reuse an older lookup. */
export function useInterviewServiceSummary(enabled: boolean, modelServer: boolean, options: SpeechOptions) {
  const owner = useCloudAccount(state => JSON.stringify([state.state.localMode ? 'local' : state.state.user?.id, state.revision]));
  const modelId = useAuth(state => modelServer && state.session?.mode === 'self-hosted' ? state.session.user.id : undefined);
  const scope = enabled && (modelServer || options.speechModel === 'server')
    ? JSON.stringify([owner, modelServer, modelId, options.speechModel === 'server' ? options.speechServer : null]) : undefined;
  const [snapshot, setSnapshot] = useState<{ scope: string; selected: string | null; servers: ServerName[] }>();
  useEffect(() => {
    setSnapshot(undefined);
    if (!scope) return;
    let current = true;
    void (async () => {
      try {
        const value = await selfHostedServers.list();
        if (current) setSnapshot({ scope, selected: value.selected,
          servers: value.servers.map(({ id, kind, name }) => ({ id, kind, name })) });
      } catch { /* Keep the original labels if public metadata is unavailable. */ }
    })();
    return () => { current = false; };
  }, [scope]);
  const visible = snapshot?.scope === scope ? snapshot : undefined;
  return {
    modelServerName: modelServer ? visible?.servers.find(server => server.kind === 'model' &&
      server.id === (modelId ?? visible.selected))?.name ?? t(speechModelLabels.server) : undefined,
    speech: interviewSpeechSummary(options, visible?.servers),
  };
}
