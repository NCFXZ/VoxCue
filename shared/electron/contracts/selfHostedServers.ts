import type { ApiKeyField } from './presentation';
import { isChatModelId } from './chat';

/** Public server metadata. Access tokens stay in the main process. */
export type SelfHostedServerKind = 'model' | 'speech';
export const speechServerProtocols = ['streaming', 'sentence'] as const;
export type SpeechServerProtocol = (typeof speechServerProtocols)[number];
/** `streaming` speaks the FunASR runtime WebSocket protocol; `sentence` the OpenAI transcription API. */
export const supportedSpeechServerProtocols: readonly SpeechServerProtocol[] = ['streaming', 'sentence'];
export const selfHostedServerLimit = 20;

export interface SelfHostedServerInput {
  /** Present when editing. A blank token retains a saved token for the same service address only. */
  id?: string;
  kind: SelfHostedServerKind;
  name: string;
  url: string;
  model?: string;
  protocol?: SpeechServerProtocol;
  /** Model servers only. Missing keeps profile proposals enabled for existing servers. */
  allowProfileChanges?: boolean;
}
export interface SelfHostedServer extends Required<Pick<SelfHostedServerInput, 'id'>>,
  Omit<SelfHostedServerInput, 'id'> {
  hasToken: boolean;
}
export interface SelfHostedServerList {
  servers: SelfHostedServer[];
  /** The model server used when the AI service mode is `self-hosted`. */
  selected: string | null;
}
export interface SelfHostedServerStatus {
  reachable: boolean;
  latencyMs?: number;
  models?: number;
}
export interface SelfHostedServers {
  list(): Promise<SelfHostedServerList>;
  /** Opens the native token field; the dialog's fields arrive through `draft`. */
  configure(
    kind: SelfHostedServerKind,
    requestId: string,
    field: ApiKeyField,
  ): Promise<boolean | { inputError: string }>;
  /** Latest dialog values. The native field can submit on Enter without the renderer. */
  draft(requestId: string, input: SelfHostedServerInput): Promise<void>;
  /** Removes only the saved token; server configuration and selection are retained. */
  clearToken(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  select(id: string): Promise<void>;
  status(id: string): Promise<SelfHostedServerStatus>;
}

const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export function isServerId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value);
}
// Names and model ids are shown and sent as-is; reject controls and invisible separators.
const plainText = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() === value && value.length >= 1 && value.length <= max &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

/** Returns the base URL without a trailing slash, or throws a user-facing message. */
export function serverBaseUrl(value: unknown, kind: SelfHostedServerKind): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw Error('请输入服务地址。');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw Error('服务地址格式无效。');
  }
  const protocols = kind === 'speech' ? ['http:', 'https:', 'ws:', 'wss:'] : ['http:', 'https:'];
  if (!protocols.includes(url.protocol))
    throw Error(kind === 'speech' ? '服务地址须以 http、https、ws 或 wss 开头。' : '服务地址须以 http 或 https 开头。');
  if (url.username || url.password) throw Error('请勿在服务地址中填写用户名或密码，请使用访问令牌。');
  if (url.search || url.hash) throw Error('服务地址不能包含查询参数。');
  return url.href.replace(/\/+$/, '');
}

export function parseSelfHostedServerInput(value: unknown): SelfHostedServerInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('服务器配置无效。');
  const input = value as Record<string, unknown>;
  const allowed = ['id', 'kind', 'name', 'url', 'model', 'protocol', 'allowProfileChanges'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw Error('服务器配置无效。');
  const { id, kind, name, model, protocol, allowProfileChanges } = input;
  if (id !== undefined && !isServerId(id)) throw Error('服务器配置无效。');
  if (kind !== 'model' && kind !== 'speech') throw Error('服务器配置无效。');
  if (Object.hasOwn(input, 'allowProfileChanges') &&
      (kind !== 'model' || typeof allowProfileChanges !== 'boolean')) throw Error('服务器配置无效。');
  if (!plainText(name, 40)) throw Error('请输入 1–40 个字符的名称。');
  if (model !== undefined && !(kind === 'model' ? isChatModelId(model) : plainText(model, 200)))
    throw Error('模型名称无效。');
  if (kind === 'model' ? protocol !== undefined
    : !speechServerProtocols.includes(protocol as SpeechServerProtocol)) throw Error('服务器配置无效。');
  const url = serverBaseUrl(input.url, kind);
  if (protocol === 'sentence' && !/^https?:/.test(url)) throw Error('按句上传须使用 http 或 https 地址。');
  if (protocol === 'streaming' && !/^wss?:/.test(url)) throw Error('实时流式须使用 ws 或 wss 地址。');
  return {
    ...(id ? { id } : {}),
    kind,
    name: name as string,
    url,
    ...(model ? { model: model as string } : {}),
    ...(protocol ? { protocol: protocol as SpeechServerProtocol } : {}),
    ...(allowProfileChanges !== undefined ? { allowProfileChanges: allowProfileChanges as boolean } : {}),
  };
}

/** Plain HTTP/WS only stays private when the server is on this computer. */
export function exposesServerTraffic(value: string) {
  try {
    const { protocol, hostname } = new URL(value.trim());
    return (protocol === 'http:' || protocol === 'ws:') &&
      !['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  } catch {
    return false;
  }
}
