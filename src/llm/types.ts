export type ProviderType = 'anthropic' | 'openai' | 'openrouter' | 'custom';

export interface ProviderConfig {
  type: ProviderType;
  apiKey?: string;
  baseUrl?: string;
  siteUrl?: string;
  siteName?: string;
  authMethod?: 'api_key' | 'oauth';
  oauthAccessToken?: string;
}

export interface AuthProviderInfo {
  type: ProviderType;
  label: string;
  supportsOAuth: boolean;
  supportsApiKey: boolean;
  oauthClientId?: string;
  oauthAuthUrl?: string;
  oauthTokenUrl?: string;
  oauthScopes?: string[];
  apiKeyUrl: string;
  hasBaseUrl: boolean;
  description: string;
}

export type ThinkingLevel =
  | 'default'
  | 'low'
  | 'medium'
  | 'high'
  | 'max'
  /** @deprecated use "default" */
  | 'none'
  /** @deprecated use "max" */
  | 'auto';

export interface ModelCapabilities {
  supportsThinking: boolean;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsStreaming: boolean;
  maxContextTokens: number;
  maxOutputTokens: number;
  thinkingTokenBudgets?: {
    low: number
    medium: number
    high: number
    max?: number
    /** @deprecated use max */
    auto?: number
  };
}

export interface ModelInfo {
  id: string;
  name: string;
  provider: ProviderType;
  capabilities: ModelCapabilities;
  pricing?: { inputPer1M: number; outputPer1M: number; thinkingPer1M?: number };
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ContentBlock {
  type: 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image';
  text?: string;
  toolId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResultId?: string;
  toolResultContent?: string | ContentBlock[];
  toolResultIsError?: boolean;
  durationMs?: number;
  imageUrl?: string;
  imageBase64?: string;
  imageMediaType?: string;
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: ContentBlock[];
  rawText: string;
  timestamp: number;
  tokenCount?: number;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  durationMs?: number;
}

export interface LLMRequest {
  model: ModelInfo;
  messages: ChatMessage[];
  systemPrompt?: string;
  tools?: LLMToolDefinition[];
  thinkingLevel?: ThinkingLevel;
  maxOutputTokens?: number;
  temperature?: number;
  stream: boolean;
}

export interface LLMToolDefinition {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

export type LLMStreamEventType =
  | 'thinking_start'
  | 'thinking_delta'
  | 'thinking_end'
  | 'text_start'
  | 'text_delta'
  | 'text_end'
  | 'tool_use_start'
  | 'tool_use_delta'
  | 'tool_use_end'
  | 'tool_result'
  | 'message_start'
  | 'message_end'
  | 'error';

export interface LLMStreamEvent {
  type: LLMStreamEventType;
  delta?: string;
  toolId?: string;
  toolName?: string;
  toolInputDelta?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string;
  toolSuccess?: boolean;
  durationMs?: number;
  stopReason?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    thinkingTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  error?: string;
}

export type LLMStreamCallback = (event: LLMStreamEvent) => void;

export interface ChatSession {
  id: string;
  title: string;
  model: ModelInfo;
  thinkingLevel: ThinkingLevel;
  messages: ChatMessage[];
  systemPrompt: string;
  tokenBudget: number;
  usedTokens: number;
  createdAt: number;
  updatedAt: number;
  projectRoot?: string;
}

export interface ILLMProvider {
  readonly type: ProviderType;
  listModels(): Promise<ModelInfo[]>;
  chat(request: LLMRequest, onEvent: LLMStreamCallback): Promise<void>;
  countTokens(messages: ChatMessage[], model: ModelInfo): Promise<number>;
  validateKey(): Promise<boolean>;
}

export type { ContextWindowState } from '../session/ContextWindow';
