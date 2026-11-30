import type { AppUsage, ChatEvent, ChatModel, ChatRequest, ChatResult, TokenUsage } from '../../contracts/chat';
import type { AccountUsage } from '../../contracts/accountUsage';
import type { CopilotCallRoute } from '../../contracts/telemetryAi';

export type ChatCompletion = Omit<Extract<ChatResult, { ok: true }>, 'ok'>;
/** Main-only observation at the provider's answer dispatch, after model and attachment preparation. */
export type ChatUsageObserver = {
  dispatched(providerId: string): void;
  tokens(responseId: string | undefined, usage: TokenUsage): void;
  copilotCall?(callId: string, actual: CopilotCallRoute, usage?: TokenUsage, failed?: boolean): void;
};
export interface ChatRequestScope {
  stream(
    request: ChatRequest,
    emit: (event: ChatEvent) => void,
    signal: AbortSignal,
    observer?: ChatUsageObserver,
  ): Promise<ChatCompletion>;
  dispose(): void;
}
// Native application code depends on this port, not a specific AI provider.
export interface AIChatService {
  /** Main-process-only options; never accepted from Renderer or sent to a provider. */
  beginRequest?(options?: { retrievalQuery?: string; references?: boolean }): ChatRequestScope;
  models(force?: boolean, signal?: AbortSignal): Promise<ChatModel[]>;
  accountUsage?(): Promise<AccountUsage | null>;
  usage(): Promise<AppUsage>;
  resetUsage(): Promise<AppUsage>;
  stream(
    request: ChatRequest,
    emit: (event: ChatEvent) => void,
    signal: AbortSignal,
    observer?: ChatUsageObserver,
  ): Promise<ChatCompletion>;
}
