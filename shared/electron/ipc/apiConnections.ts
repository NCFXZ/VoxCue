import {
  isApiProvider,
  parseApiConnectionConfig,
  type ApiKeyField,
  type ApiKeyPromptCommand,
  type ApiProvider,
} from '../contracts/apiConnections';
import { isServerId, parseSelfHostedServerInput } from '../contracts/selfHostedServers';
import type { ProfileApiConnections } from '../application/apiConnections';
import type { ProfileSelfHostedServers } from '../application/selfHostedServers';
import type { ProfileSpeechApiKeys } from '../application/speechApiKeys';
import { isSpeechApiProvider, resolveSpeechApiRegion, type SpeechApiProvider, type SpeechApiRegion, type SpeechApiUsage } from '../contracts/speechApi';
import { publicFailure } from '../backend/chat/errors';
import { handleDesktop, isMainDocumentNavigation, sendDesktop } from './handle';

const consoles: Record<ApiProvider, { keys: string; billing: string }> = {
  openai: {
    keys: 'https://platform.openai.com/api-keys',
    billing: 'https://platform.openai.com/settings/organization/billing/overview',
  },
  deepseek: {
    keys: 'https://platform.deepseek.com/api_keys',
    billing: 'https://platform.deepseek.com/usage',
  },
  kimi: {
    keys: 'https://platform.kimi.com/console/api-keys',
    billing: 'https://platform.kimi.com/console/fee-detail',
  },
  gemini: {
    keys: 'https://aistudio.google.com/apikey',
    billing: 'https://aistudio.google.com/billing',
  },
};
const speechConsoles: Record<SpeechApiProvider, { keys: string; billing: string }> = {
  openai: consoles.openai,
  aliyun: {
    keys: 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key',
    billing: 'https://usercenter2.aliyun.com/finance/expense-report/expense-detail',
  },
  volcengine: {
    keys: 'https://console.volcengine.com/speech/new/setting/apikeys?projectName=default',
    billing: 'https://console.volcengine.com/finance/bill/detail',
  },
};
function fieldBounds(value: unknown): ApiKeyField {
  if (!value || typeof value !== 'object' ||
      Object.keys(value).some(key => !['x', 'y', 'width', 'height', 'clip', 'dark', 'background', 'foreground', 'focus'].includes(key)))
    throw Error('Invalid input field');
  const { x, y, width, height, clip, dark, background, foreground, focus } = value as ApiKeyField;
  const bounded = (n: number, min: number, max: number) =>
    Number.isFinite(n) && n >= min && n <= max;
  if (
    !bounded(x, clip ? -1024 : 0, 32768) ||
    !bounded(y, clip ? -128 : 0, 32768) ||
    !bounded(width, 1, 1024) ||
    !bounded(height, 1, 128) ||
    typeof dark !== 'boolean' || (focus !== undefined && typeof focus !== 'boolean') ||
    [background, foreground].some(color => color !== undefined &&
      (typeof color !== 'string' || !/^#[a-f\d]{6}$/i.test(color)))
  )
    throw Error('Invalid input field');
  if (clip !== undefined && (!clip || typeof clip !== 'object' ||
      Object.keys(clip).some(key => !['left', 'top', 'right', 'bottom'].includes(key)) ||
      !bounded(clip.left, 0, width) || !bounded(clip.right, clip.left, width) ||
      !bounded(clip.top, 0, height) || !bounded(clip.bottom, clip.top, height)))
    throw Error('Invalid input field');
  return { x, y, width, height, dark,
    ...(clip ? { clip: { left: clip.left, top: clip.top, right: clip.right, bottom: clip.bottom } } : {}),
    ...(background ? { background } : {}), ...(foreground ? { foreground } : {}),
    ...(focus !== undefined ? { focus } : {}) };
}
function promptCommand(value: unknown): ApiKeyPromptCommand {
  if (!value || typeof value !== 'object') throw Error('Invalid input action');
  const keys = Object.keys(value);
  const command = value as ApiKeyPromptCommand;
  if (keys.length === 2 && command.action === 'layout')
    return { action: 'layout', field: fieldBounds(command.field) };
  if (keys.length === 2 && command.action === 'visibility' && typeof command.visible === 'boolean')
    return { action: 'visibility', visible: command.visible };
  if (keys.length === 1 && ['focus', 'blur', 'submit', 'cancel'].includes(command.action)) return command;
  throw Error('Invalid input action');
}
function requestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value))
    throw Error('Invalid input request');
  return value;
}
export function registerApiConnectionIpc(ports: {
  requireMain(event: Electron.IpcMainInvokeEvent): void;
  current(): Pick<ProfileApiConnections, 'list' | 'configure' | 'remove' | 'balance'>;
  checkChange(provider: ApiProvider, remove: boolean): void;
  servers(): Pick<ProfileSelfHostedServers, 'list' | 'configure' | 'clearToken' | 'remove' | 'select' | 'status'>;
  /** A saved server id, or the kind and id of a dialog draft. */
  checkServerChange(target: { kind: 'model' | 'speech'; id?: string } | string, remove: boolean): void;
  promptToken(signal: AbortSignal, field: ApiKeyField, tab: (backwards: boolean) => void, focused: () => void): Promise<string | null>;
  speechKeys(): Pick<ProfileSpeechApiKeys, 'list' | 'configure' | 'remove'>;
  speechUsage(provider: SpeechApiProvider, region?: SpeechApiRegion): Promise<SpeechApiUsage>;
  checkSpeechKeyChange(provider: SpeechApiProvider, remove: boolean): void;
  promptSpeechKey(
    provider: SpeechApiProvider,
    signal: AbortSignal,
    field: ApiKeyField,
    tab: (backwards: boolean) => void,
    focused: () => void,
  ): Promise<string | null>;
  prompt(
    provider: ApiProvider,
    signal: AbortSignal,
    field: ApiKeyField,
    tab: (backwards: boolean) => void,
    focused: () => void,
  ): Promise<string | null>;
  control(command: ApiKeyPromptCommand): Promise<void> | void;
  open(url: string): Promise<void>;
}) {
  let active:
    | {
        id: string;
        sender: Electron.WebContents;
        api: ReturnType<typeof ports.current>;
        controller: AbortController;
        draft?: unknown;
      }
    | undefined;
  function context(event: Electron.IpcMainInvokeEvent, extra: unknown[]) {
    ports.requireMain(event);
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || extra.length)
      throw Error('Invalid API connection request');
    return ports.current();
  }
  function provider(value: unknown) {
    if (!isApiProvider(value)) throw Error('Invalid API provider');
    return value;
  }
  const failed = (error: unknown): never => {
    throw Error(publicFailure(error).message);
  };
  handleDesktop('api-keys:list', (event, ...extra) => context(event, extra).list().catch(failed));
  // One native secret field at a time, shared by API keys and server tokens.
  async function promptSession<T>(
    event: Electron.IpcMainInvokeEvent,
    token: unknown,
    bounds: unknown,
    extra: unknown[],
    checkTarget: () => void,
    run: (prompt: (signal: AbortSignal) => Promise<string | null>, check: () => void, signal: AbortSignal) => Promise<T>,
    prompt: (signal: AbortSignal, field: ApiKeyField, tab: (backwards: boolean) => void, focused: () => void) => Promise<string | null>,
  ) {
    const api = context(event, extra);
    const id = requestId(token);
    const field = fieldBounds(bounds);
    if (active) throw Error('API 密钥操作正在进行。');
    const check = () => {
      if (context(event, []) !== api) throw Error('账号已变化，请重新操作。');
      checkTarget();
    };
    check();
    const controller = new AbortController();
    active = { id, sender: event.sender, api, controller };
    const cancel = () => controller.abort();
    const navigation = (details: Electron.WebContentsDidStartNavigationEventParams) => {
      if (isMainDocumentNavigation(details)) cancel();
    };
    const tab = (backwards: boolean) => {
      if (!controller.signal.aborted && active?.controller === controller)
        sendDesktop(event.sender, 'api-keys:tab', id, backwards);
    };
    const focused = () => {
      if (!controller.signal.aborted && active?.controller === controller)
        sendDesktop(event.sender, 'api-keys:focus', id);
    };
    event.sender.once('destroyed', cancel);
    event.sender.once('render-process-gone', cancel);
    event.sender.on('did-start-navigation', navigation);
    try {
      return await run(async (signal) => {
        const key = await prompt(signal, field, tab, focused);
        if (key !== null && !signal.aborted && active?.controller === controller) {
          check();
          sendDesktop(event.sender, 'api-keys:submitted', id);
        }
        return key;
      }, check, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return false;
      return failed(error);
    } finally {
      if (active?.controller === controller) active = undefined;
      event.sender.off('destroyed', cancel);
      event.sender.off('render-process-gone', cancel);
      event.sender.off('did-start-navigation', navigation);
    }
  }
  handleDesktop('api-keys:configure', (event, value, token, bounds, ...extra) => {
    const config = parseApiConnectionConfig(value);
    return promptSession(event, token, bounds, extra, () => ports.checkChange(config.provider, false),
      (prompt, check, signal) => ports.current().configure(config, prompt, check, signal),
      (signal, field, tab, focused) => ports.prompt(config.provider, signal, field, tab, focused));
  });
  handleDesktop('api-keys:control', (event, token, value, ...extra) => {
    const api = context(event, extra);
    const id = requestId(token);
    const command = promptCommand(value);
    if (!active || active.id !== id || active.sender !== event.sender || active.api !== api) return;
    if (command.action === 'cancel') active.controller.abort();
    else if (!active.controller.signal.aborted) return ports.control(command);
  });
  handleDesktop('api-keys:remove', (event, value, ...extra) => {
    const api = context(event, extra);
    const id = provider(value);
    ports.checkChange(id, true);
    return api.remove(id).catch(failed);
  });
  handleDesktop('api-keys:balance', (event, value, ...extra) =>
    context(event, extra).balance(provider(value)).catch(failed),
  );
  const serverId = (value: unknown) => {
    if (!isServerId(value)) throw Error('Invalid server');
    return value;
  };
  handleDesktop('servers:list', (event, ...extra) => {
    context(event, extra);
    return ports.servers().list().catch(failed);
  });
  handleDesktop('servers:configure', (event, kind, token, bounds, ...extra) => {
    if (kind !== 'model' && kind !== 'speech') throw Error('Invalid server');
    let submittedDraft: unknown;
    const draft = () => (submittedDraft = active?.draft);
    const target = () => {
      try {
        const { id } = parseSelfHostedServerInput(submittedDraft ?? active?.draft);
        return { kind, id };
      } catch {
        return { kind };
      }
    };
    return promptSession(event, token, bounds, extra, () => ports.checkServerChange(target(), false),
      (prompt, check, signal) => ports.servers().configure(kind, draft, prompt, check, signal),
      (signal, field, tab, focused) => ports.promptToken(signal, field, tab, focused));
  });
  handleDesktop('servers:draft', (event, token, value, ...extra) => {
    const api = context(event, extra);
    const id = requestId(token);
    if (!active || active.id !== id || active.sender !== event.sender || active.api !== api) return;
    if (JSON.stringify(value ?? null).length > 8192) throw Error('Invalid server');
    active.draft = value;
  });
  handleDesktop('servers:clear-token', (event, value, ...extra) => {
    const api = context(event, extra);
    const id = serverId(value);
    const servers = ports.servers();
    return servers.clearToken(id, (kind) => {
      if (context(event, []) !== api || ports.servers() !== servers) throw Error('账号已变化，请重新操作。');
      ports.checkServerChange({ kind, id }, false);
    }).catch(failed);
  });
  handleDesktop('servers:remove', async (event, value, ...extra) => {
    const api = context(event, extra);
    const id = serverId(value);
    const servers = ports.servers();
    const saved = (await servers.list().catch(failed)).servers.find((server) => server.id === id);
    if (context(event, []) !== api || ports.servers() !== servers) throw Error('账号已变化，请重新操作。');
    if (!saved) throw Error('该服务器已被移除，请刷新后重试。');
    ports.checkServerChange({ kind: saved.kind, id }, true);
    return servers.remove(id, saved.kind).catch(failed);
  });
  handleDesktop('servers:select', (event, value, ...extra) => {
    context(event, extra);
    const id = serverId(value);
    ports.checkServerChange(id, false);
    return ports.servers().select(id).catch(failed);
  });
  handleDesktop('servers:status', (event, value, ...extra) => {
    context(event, extra);
    return ports.servers().status(serverId(value)).catch(failed);
  });
  const speechProvider = (value: unknown) => {
    if (!isSpeechApiProvider(value)) throw Error('Invalid speech provider');
    return value;
  };
  handleDesktop('speech-keys:list', (event, selectedRegion, ...extra) => {
    context(event, extra);
    const region = resolveSpeechApiRegion('aliyun', selectedRegion);
    return ports.speechKeys().list(region).catch(failed);
  });
  handleDesktop('speech-keys:configure', (event, value, token, bounds, selectedRegion, ...extra) => {
    const provider = speechProvider(value);
    const region = resolveSpeechApiRegion(provider, selectedRegion);
    return promptSession(event, token, bounds, extra, () => ports.checkSpeechKeyChange(provider, false),
      (prompt, check, signal) => ports.speechKeys().configure(provider, prompt, check, signal, region),
      (signal, field, tab, focused) => ports.promptSpeechKey(provider, signal, field, tab, focused));
  });
  handleDesktop('speech-keys:remove', (event, value, selectedRegion, ...extra) => {
    context(event, extra);
    const provider = speechProvider(value);
    const region = resolveSpeechApiRegion(provider, selectedRegion);
    ports.checkSpeechKeyChange(provider, true);
    return ports.speechKeys().remove(provider, region).catch(failed);
  });
  handleDesktop('speech-keys:open', (event, value, destination, selectedRegion, ...extra) => {
    context(event, extra);
    if (destination !== 'keys' && destination !== 'billing') throw Error('Invalid speech API link');
    const provider = speechProvider(value), region = resolveSpeechApiRegion(provider, selectedRegion);
    const url = provider === 'aliyun' && region === 'singapore' && destination === 'keys'
      ? 'https://bailian.console.aliyun.com/ap-southeast-1/model/settings/api-key' : speechConsoles[provider][destination];
    return ports.open(url);
  });
  handleDesktop('speech-keys:usage', (event, value, selectedRegion, ...extra) => {
    const owner = context(event, extra);
    const provider = speechProvider(value), region = resolveSpeechApiRegion(provider, selectedRegion);
    return ports.speechUsage(provider, region).then(usage => {
      if (ports.current() !== owner) throw Error('账号已变化，请重新操作。');
      return usage;
    }).catch(failed);
  });
  handleDesktop('api-keys:open', (event, value, destination, ...extra) => {
    context(event, extra);
    if (destination !== 'keys' && destination !== 'billing') throw Error('Invalid API link');
    return ports.open(consoles[provider(value)][destination]);
  });
}
