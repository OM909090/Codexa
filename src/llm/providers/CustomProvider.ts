import { OpenAIProvider } from './OpenAIProvider';
import { BaseProvider } from './BaseProvider';
import type { ModelInfo, ChatMessage, LLMRequest, LLMStreamCallback, ProviderConfig } from '../types';

export class CustomProvider extends BaseProvider {
  readonly type = 'custom' as const;
  private openaiDelegate: OpenAIProvider;
  private baseUrl: string;
  private apiKey: string;

  constructor(config: ProviderConfig) {
    super();
    if (!config.baseUrl) throw new Error('CustomProvider requires baseUrl');
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey ?? config.oauthAccessToken ?? '';
    this.openaiDelegate = new OpenAIProvider(config.apiKey, this.baseUrl, config.oauthAccessToken);
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      const response = await fetch(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (!response.ok) return this.fallbackModel();
      const data = await response.json() as { data?: Array<{ id: string }> };
      const models = data.data;
      if (!Array.isArray(models) || models.length === 0) return this.fallbackModel();
      return models.map((m) => ({
        id: m.id,
        name: m.id,
        provider: 'custom' as const,
        capabilities: {
          supportsThinking: false, supportsTools: true, supportsVision: false, supportsStreaming: true,
          maxContextTokens: 131072, maxOutputTokens: 16384,
        },
      }));
    } catch {
      return this.fallbackModel();
    }
  }

  private fallbackModel(): ModelInfo[] {
    return [{
      id: 'local-model', name: 'Local Model', provider: 'custom',
      capabilities: { supportsThinking: false, supportsTools: true, supportsVision: false, supportsStreaming: true, maxContextTokens: 131072, maxOutputTokens: 16384 },
    }];
  }

  async validateKey(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/models`, {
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
