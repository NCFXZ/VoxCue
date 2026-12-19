import type {
  PersonalInfo,
  ProfileChanges,
  ProfilePreview,
  ProfileGeneration,
  SkillSourceIssue,
} from './profile';
import type { ChatActivity } from './activity';
export type { ChatActivity } from './activity';
export interface ModelProvider {
  id: string;
  name: string;
  dataRecipient: string;
  modelName?: string;
  modelVendor?: string;
  /** The saved self-hosted server that produced this answer. */
  serverId?: string;
}
export const chatGPTProvider: ModelProvider = {
  id: 'chatgpt',
  name: 'ChatGPT',
  dataRecipient: 'OpenAI',
};
export const copilotProvider: ModelProvider = {
  id: 'copilot',
  name: 'GitHub Copilot',
  dataRecipient: 'GitHub Copilot',
};
export interface ChatModel {
  id: string;
  label: string;
  description: string;
  provider?: ModelProvider;
  reasoningEfforts?: ReasoningEffort[];
  /** Catalog metadata only. Auto leaves the effort unset on requests. */
  defaultReasoningEffort?: ReasoningEffort;
}
export const CHAT_MODEL_CATALOG_TTL_MS = 300_000;
/** Shared by model configuration, catalog parsing and chat request validation. */
export function isChatModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    !/[^\w./:-]/.test(value)
  );
}
export const reasoningEfforts = [
  'none',
  'on',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}
export interface AppUsage extends TokenUsage {
  requests: number;
  updatedAt: number | null;
}
export interface ChatSource {
  title: string;
  url: string;
}
export const GOOGLE_SEARCH_SUGGESTIONS_LIMIT = 100000;
export interface LocalChatSource {
  reference: string;
  itemId: string;
  documentId: string;
  baseId: string;
  revision: string;
  source: string;
  title: string;
  page?: number;
  section: string;
  matchedItemId?: string;
  scope?: 'excerpt';
}
export function chatDiagnostic(value: unknown) {
  return typeof value === 'string' && /^[\w.:[\]-]{1,160}$/.test(value) ? value : undefined;
}
export interface ChatFailure {
  message: string;
  code?: string;
  status?: number;
  requestId?: string;
  param?: string;
  /** A terminal provider review withheld the previously streamed answer. */
  discardPartial?: boolean;
}
export interface ChatFile {
  name: string;
  bytes: Uint8Array;
}
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
  files?: ChatFile[];
}
export const CHAT_TEXT_LIMIT = 200000;
export const CHAT_INSTRUCTIONS_LIMIT = 60000;
export const CHAT_TURN_LIMIT = 100;
export const CHAT_FILE_LIMIT = 20;
export const CHAT_FILE_NAME_LIMIT = 300;
export const CHAT_FILE_BYTES_LIMIT = 20 * 1024 * 1024;
export const CHAT_FILES_BYTES_LIMIT = 32 * 1024 * 1024;
export interface ChatRequest {
  id: string;
  modelId: string;
  effort?: ReasoningEffort;
  webSearch: boolean;
  instructions: string;
  turns: ChatTurn[];
  profile?: PersonalInfo;
  profileTask?: 'skills';
  knowledgeBaseId?: string | null;
}
export type ChatEvent =
  | { id: string; type: 'provider'; provider: ModelProvider }
  | { id: string; type: 'interview-retry'; attempt: number; limit: number }
  | { id: string; type: 'profile-preview'; preview: ProfilePreview; generation?: ProfileGeneration }
  | { id: string; type: 'delta'; text: string; /** Replace a previous failed attempt's visible draft. */ replace?: true }
  | { id: string; type: 'reasoning-summary'; text: string }
  | { id: string; type: 'search' }
  | { id: string; type: 'activity'; activity: ChatActivity }
  | { id: string; type: 'sources'; sources: ChatSource[] }
  | { id: string; type: 'google-search-suggestions'; html: string };
/** Received public content only; never a confirmable profile proposal. */
export interface ChatPartialResponse {
  answerText?: string;
  reasoningSummary?: string;
  profilePreview?: ProfilePreview;
  activity?: ChatActivity;
  activities?: ChatActivity[];
  sources?: ChatSource[];
  googleSearchSuggestions?: string;
}
export type ChatResult =
  | {
      ok: true;
      provider?: ModelProvider;
      usage: TokenUsage | null;
      sources: ChatSource[];
      googleSearchSuggestions?: string;
      localSources?: LocalChatSource[];
      warning?: string;
      /** The answer completed, but its profile proposal was not reliable and was discarded. */
      profileWarning?: string;
      rag?: {
        mode: 'local';
        hits: number;
        evidenceCount: number;
        omitted: number;
        contextBytes: number;
        retrievalMs: number;
      };
      profileChanges?: ProfileChanges;
      skillSourceIssues?: SkillSourceIssue[];
      answerText?: string;
      reasoningSummary?: string;
      activities?: ChatActivity[];
    }
  | { ok: false; error: ChatFailure; partial?: ChatPartialResponse };
export const emptyUsage = (): AppUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  requests: 0,
  updatedAt: null,
});
