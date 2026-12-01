import type { ApiKeyField } from '../../electron/contracts/apiConnections';
import type {
  SelfHostedServerInput,
  SelfHostedServerKind,
} from '../../electron/contracts/selfHostedServers';

function servers() {
  if (!window.desktop?.servers) throw Error('请在桌面应用中连接自建服务器。');
  return window.desktop.servers;
}

export const selfHostedServers = {
  list: async () => servers().list(),
  configure: (kind: SelfHostedServerKind, requestId: string, field: ApiKeyField) =>
    servers().configure(kind, requestId, field),
  draft: (requestId: string, input: SelfHostedServerInput) => servers().draft(requestId, input),
  remove: (id: string) => servers().remove(id),
  clearToken: (id: string) => servers().clearToken(id),
  select: (id: string) => servers().select(id),
  status: (id: string) => servers().status(id),
};
