import { OpenAIProvider } from './OpenAIProvider';
import { BaseProvider } from './BaseProvider';
import type {
  ModelInfo, ChatMessage, LLMRequest, LLMStreamCallback, ProviderConfig,
} from '../types';

const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

export const OPENROUTER_FEATURED: ModelInfo[] = [
  { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1', provider: 'openrouter', capabilities: { supportsThinking: true, supportsTools: true, supportsVision: false, supportsStreaming: true, maxContextTokens: 131072, maxOutputTokens: 16384, thinkingTokenBudgets: { low: 4000, medium: 10000, high: 32000, max: 32000 } } },
  { id: 'meta-llama/llama-3.3-70b-instruct', name: 'Llama 3.3 70B', provider: 'openrouter', capabilities: { supportsThinking: false, supportsTools: true, supportsVision: false, supportsStreaming: true, maxContextTokens: 131072, maxOutputTokens: 16384 } },
  { id: 'google/gemini-2.5-pro-preview', name: 'Gemini 2.5 Pro', provider: 'openrouter', capabilities: { supportsThinking: true, supportsTools: true, supportsVision: true, supportsStreaming: true, maxContextTokens: 1048576, maxOutputTokens: 65536, thinkingTokenBudgets: { low: 4000, medium: 10000, high: 32000, max: 32000 } } },
  { id: 'mistralai/mistral-large-2411', name: 'Mistral Large', provider: 'openrouter', capabilities: { supportsThinking: false, supportsTools: true, supportsVision: false, supportsStreaming: true, maxContextTokens: 131072, maxOutputTokens: 16384 } },
  { id: 'qwen/qwq-32b-preview', name: 'QwQ 32B', provider: 'openrouter', capabilities: { supportsThinking: true, supportsTools: true, supportsVision: false, supportsStreaming: true, maxContextTokens: 131072, maxOutputTokens: 16384, thinkingTokenBudgets: { low: 4000, medium: 10000, high: 32000, max: 32000 } } },
];

export class OpenRouterProvider extends BaseProvider {
  readonly type = 'openrouter' as const;
  private openaiDelegate: OpenAIProvider;
  private apiKey: string;
  private siteUrl: string;
  private siteName: string;

  constructor(config: ProviderConfig) {
    super();
    this.apiKey = config.apiKey ?? config.oauthAccessToken ?? '';
    this.siteUrl = config.siteUrl ?? 'https://antigravity.dev';
    this.siteName = config.siteName ?? 'Antigravity';
    this.openaiDelegate = new OpenAIProvider(config.apiKey, OPENROUTER_BASE, config.oauthAccessToken);
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const response = await fetch(`${OPENROUTER_BASE}/models`, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'HTTP-Referer': this.siteUrl,
          'X-Title': this.siteName,
        },
      });
      if (!response.ok) return OPENROUTER_FEATURED;
      const data = await response.json() as { data?: Array<{ id: string; name?: string; context_length?: number; max_output_tokens?: number }> };
      const models = data.data;
      if (!Array.isArray(models)) return OPENROUTER_FEATURED;
      return models.slice(0, 200).map((m) => ({
        id: m.id,
        name: m.name ?? m.id,
        provider: 'openrouter' as const,
        capabilities: {
          supportsThinking: false, supportsTools: true, supportsVision: false, supportsStreaming: true,
          maxContextTokens: m.context_length ?? 131072,
          maxOutputTokens: m.max_output_tokens ?? 16384,
        },
      }));
    } catch {
      return OPENROUTER_FEATURED;
    }
  }

  async validateKey(): Promise<boolean> {
    try {
      const response = await fetch(`${OPENROUTER_BASE}/auth/key`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async chat(request: LLMRequest, onEvent: LLMStreamCallback): Promise<void> {
    await this.openaiDelegate.chat(request, onEvent);
  }

  async countTokens(messages: ChatMessage[], model: ModelInfo): Promise<number> {
    return this.openaiDelegate.countTokens(messages, model);
  }
}
