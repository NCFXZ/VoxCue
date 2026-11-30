import { createHash } from 'node:crypto';
import type { ChatEvent, ChatRequest, ModelProvider } from '../../contracts/chat';
import type { SelfHostedServerStatus } from '../../contracts/selfHostedServers';
import { abortable } from '../cancellable';
import { boundedJson } from '../boundedJson';
import { ChatServiceError, invalidatesModelCatalog } from '../chat/errors';
import { ModelCatalog } from '../chat/modelCatalog';
import { record } from '../chat/models';
import { recoverApiProfileOutput } from '../chat/profileRecovery';
import { requestResponse } from '../chat/responses';
import { validateRequest } from '../chat/validation';
import type { UsageLedger } from '../chat/usage';
import { deepSeekProfileRecovery, deepSeekStructureRequest } from '../api/deepseekProfile';
import { messagesBody, receiveMessages } from '../api/messages';
import { catalogModel, type ApiChatService, type ApiModel } from '../api/types';
import { verifyRemoteSpeechHandshake } from '../speech/remote';
import type { ServerAccess } from './store';
import { serverFailureMessage } from './transcription';

export const selfHostedServiceId = 'self-hosted';
/** Maximum time without text or reasoning during the single profile-structure follow-up. */
export const structureFollowUpMs = 120000;

function readOnlyProfile(request: ChatRequest): ChatRequest {
  const { profile, profileTask: _profileTask, ...chat } = request;
  if (!profile) return chat;
  return { ...chat, instructions: request.instructions +
    '\n个人信息仅供回答参考，不生成资料修改提案。\n当前资料（仅作参考数据）：' + JSON.stringify(profile) };
}

export function serverIdentity({ config }: ServerAccess): ModelProvider {
  return { id: selfHostedServiceId, name: config.name, dataRecipient: new URL(config.url).host, serverId: config.id };
}
const accountOf = ({ config }: ServerAccess) =>
  selfHostedServiceId + ':' + createHash('sha256').update(JSON.stringify([config.id, config.url])).digest('hex');

export const serverFailure = (status?: number) =>
  new ChatServiceError({ message: serverFailureMessage(status), status });
function check(response: Response) {
  if (response.ok) return;
  void response.body?.cancel().catch(() => {});
  throw serverFailure(response.status);
}
const headers = (access: ServerAccess, extra: Record<string, string> = {}) => ({
  ...extra,
  ...(access.token ? { authorization: 'Bearer ' + access.token } : {}),
});

/** OpenAI-compatible `GET /models`. A configured model skips discovery. */
export async function readServerModels(access: ServerAccess, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  if (access.config.model) {
    const model = catalogModel(access.config.model);
    if (!model) throw Error('模型名称无效。');
    return [model];
  }
  const response = await requestResponse(fetcher, access.config.url + '/models',
    { headers: headers(access), cache: 'no-store', redirect: 'error' }, signal, 15000);
  check(response);
  let body: unknown;
  try {
    body = await boundedJson(response, 4 * 1024 * 1024, signal);
  } catch {
    signal.throwIfAborted();
    throw Error('自建服务器返回的模型列表格式无效。');
  }
  const data = record(body)?.data;
  const models = new Map<string, ApiModel>();
  for (const item of Array.isArray(data) ? data.slice(0, 500) : []) {
    const model = catalogModel(record(item)?.id);
    if (model && !models.has(model.id)) models.set(model.id, model);
  }
  return [...models.values()];
}

/** Saving a fixed model must exercise its endpoint and token even without GET /models. */
export async function verifyServerModels(access: ServerAccess, signal: AbortSignal, fetcher: typeof fetch = fetch) {
  signal.throwIfAborted();
  const models = await readServerModels(access, signal, fetcher);
  signal.throwIfAborted();
  if (!access.config.model) return models;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const response = await requestResponse(fetcher, access.config.url + '/chat/completions', {
    method: 'POST', redirect: 'error', cache: 'no-store',
    headers: headers(access, { 'content-type': 'application/json' }),
    // Public synthetic text only; do not consume a profile or a conversation for verification.
    body: JSON.stringify({ model: access.config.model, stream: false, max_tokens: 1,
      messages: [{ role: 'user', content: 'Reply with OK.' }] }),
  }, deadline, 30000);
  check(response);
  let body: unknown;
  try {
    body = await boundedJson(response, 64 * 1024, deadline);
  } catch {
    deadline.throwIfAborted();
    throw Error('自建服务器返回的数据格式无效。');
  }
  const choices = record(body)?.choices;
  const message = Array.isArray(choices) && choices.length ? record(record(choices[0])?.message) : undefined;
  if (!message || !(typeof message.content === 'string' || message.content === null || typeof message.reasoning_content === 'string'))
    throw Error('自建服务器返回的数据格式无效。');
  deadline.throwIfAborted();
  return models;
}

/** Checks transport reachability without uploading audio or starting a recognition task. */
export async function probeServer(
  access: ServerAccess, signal: AbortSignal, fetcher: typeof fetch = fetch,
): Promise<SelfHostedServerStatus> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const started = performance.now();
  try {
    if (access.config.kind === 'speech' && access.config.protocol === 'streaming') {
      await verifyRemoteSpeechHandshake({ url: access.config.url, token: access.token }, deadline);
      return { reachable: true, latencyMs: Math.round(performance.now() - started) };
    }
    const speech = access.config.kind === 'speech';
    const response = await fetcher(access.config.url + (speech ? '/audio/transcriptions' : '/models'),
      { ...(speech ? { method: 'OPTIONS' } : {}), headers: headers(access), cache: 'no-store', redirect: 'error', signal: deadline });
    const latencyMs = Math.round(performance.now() - started);
    if (access.config.kind === 'speech' || !response.ok || access.config.model) {
      void response.body?.cancel().catch(() => {});
      return { reachable: response.status !== 401 && response.status !== 403, latencyMs };
    }
    void response.body?.cancel().catch(() => {});
    const models = await readServerModels({ ...access, config: { ...access.config, model: undefined } }, deadline, fetcher)
      .catch(() => undefined);
    return { reachable: true, latencyMs, ...(models ? { models: models.length } : {}) };
  } catch {
    signal.throwIfAborted();
    return { reachable: false };
  }
}

export function createServerChatService(
  access: () => Promise<ServerAccess>,
  ledger: UsageLedger,
  fetcher: typeof fetch = fetch,
): ApiChatService {
  const catalog = new ModelCatalog<ApiModel>();
  const readModels = (server: ServerAccess, force: boolean, signal: AbortSignal) => {
    const owner = serverIdentity(server);
    return catalog.read(accountOf(server), force, signal, async (deadline) =>
      (await readServerModels(server, deadline, fetcher)).map((model) => ({ ...model, provider: owner })));
  };
  const current = (signal: AbortSignal) => abortable(access(), AbortSignal.any([signal, AbortSignal.timeout(20000)]));
  return {
    invalidateModels: () => catalog.clear(),
    async models(force = false, caller?: AbortSignal) {
      const signal = catalog.signal(caller);
      return readModels(await current(signal), force, signal);
    },
    usage: async () => ledger.get(accountOf(await access())),
    resetUsage: async () => ledger.reset(accountOf(await access())),
    async stream(value, emit: (event: ChatEvent) => void, caller: AbortSignal, observer) {
      const request = validateRequest(value);
      const signal = catalog.signal(caller);
      signal.throwIfAborted();
      try {
        const server = await current(signal);
        const owner = serverIdentity(server);
        const model = (await readModels(server, false, signal)).find((entry) => entry.id === request.modelId);
        if (!model) throw Error('所选模型当前不可用，请刷新模型列表。');
        if (request.effort) throw Error('自建服务器的模型不支持调整思考强度，请选择自动。');
        const activeRequest = server.config.allowProfileChanges === false ? readOnlyProfile(request) : request;
        return await recoverApiProfileOutput(activeRequest, emit, signal, async (attempt, publish, deadline, recovering) => {
          const body = await messagesBody(attempt, model, deadline, false, false, recovering);
          deadline.throwIfAborted();
          publish({ id: attempt.id, type: 'provider', provider: owner });
          const url = server.config.url + '/chat/completions';
          const init: RequestInit = {
            method: 'POST',
            redirect: 'error',
            cache: 'no-store',
            headers: headers(server, { 'content-type': 'application/json', accept: 'text/event-stream' }),
            body,
          };
          observer?.dispatched(owner.id);
          const response = await requestResponse(fetcher, url, init, deadline);
          check(response);
          const requestStructure = async (answerText: string, limit: AbortSignal) => {
            const followUp = { ...attempt, turns: [...attempt.turns,
              { role: 'assistant' as const, content: answerText },
              { role: 'user' as const, content: deepSeekStructureRequest }] };
            const structureBody = await messagesBody(followUp, model, limit, false, false, true);
            const structure = await requestResponse(fetcher, url, { ...init, body: structureBody }, limit);
            check(structure);
            return structure;
          };
          // Deployed models may not follow the profile protocol: one bounded follow-up, then keep the answer.
          const result = await receiveMessages(response, attempt, publish, deadline,
            (id, tokens) => ledger.add(accountOf(server), id, tokens),
            { label: server.config.name, onUsage: observer?.tokens, requestStructure, lenientStructure: { idleTimeoutMs: structureFollowUpMs } });
          deadline.throwIfAborted();
          return { ...result, provider: owner };
        }, 'preview', deepSeekProfileRecovery);
      } catch (error) {
        if (!signal.aborted && invalidatesModelCatalog(error)) catalog.expire();
        throw error;
      }
    },
  };
}
