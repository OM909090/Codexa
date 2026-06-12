import type { ProviderConfig, ILLMProvider, ModelInfo, ChatMessage, LLMRequest, LLMStreamCallback, ProviderType } from './types';
import { AnthropicProvider } from './providers/AnthropicProvider';
import { OpenAIProvider } from './providers/OpenAIProvider';
import { OpenRouterProvider } from './providers/OpenRouterProvider';
import { CustomProvider } from './providers/CustomProvider';

export class LLMGateway {
  private providers = new Map<string, ILLMProvider>();

  private key(type: ProviderType, baseUrl?: string): string {
    return baseUrl ? `${type}:${baseUrl.replace(/\/+$/, '')}` : type;
  }

  addProvider(config: ProviderConfig): ILLMProvider {
    const k = this.key(config.type, config.baseUrl);
    const existing = this.providers.get(k);
    if (existing) return existing;

    let provider: ILLMProvider;
    switch (config.type) {
      case 'anthropic':
        provider = new AnthropicProvider(config.apiKey, config.oauthAccessToken, config.baseUrl);
        break;
      case 'openai':
        provider = new OpenAIProvider(config.apiKey, config.baseUrl, config.oauthAccessToken);
        break;
      case 'openrouter':
        provider = new OpenRouterProvider(config);
        break;
      case 'custom':
        if (!config.baseUrl) {
          throw new Error('Custom provider requires a base URL');
        }
        provider = new CustomProvider(config);
        break;
      default:
        throw new Error(`Unknown provider type: ${(config as any).type}`);
    }
    this.providers.set(k, provider);
    return provider;
  }

  getProvider(type: ProviderType, baseUrl?: string): ILLMProvider | undefined {
    return this.providers.get(this.key(type, baseUrl));
  }

  hasProvider(type: ProviderType, baseUrl?: string): boolean {
    return this.providers.has(this.key(type, baseUrl));
  }

  removeProvider(type: ProviderType, baseUrl?: string): boolean {
    return this.providers.delete(this.key(type, baseUrl));
  }

  listProviders(): Array<{ key: string; type: ProviderType; baseUrl?: string }> {
    return Array.from(this.providers.entries()).map(([key, p]) => {
      const colon = key.indexOf(':')
      const baseUrl = colon !== -1 ? key.slice(colon + 1) : undefined
      return { key, type: p.type, baseUrl: baseUrl === key ? undefined : baseUrl }
    })
  }

  async getAllModels(): Promise<{ provider: string; models: ModelInfo[] }[]> {
    const entries = Array.from(this.providers.entries());
    const results = await Promise.allSettled(
      entries.map(async ([key, provider]) => {
        const models = await provider.listModels();
        return { provider: key, models };
      })
    );
    return results
      .filter((r): r is PromiseFulfilledResult<{ provider: string; models: ModelInfo[] }> => r.status === 'fulfilled')
      .map((r) => r.value);
  }

  async getModelsForProvider(type: ProviderType, baseUrl?: string): Promise<ModelInfo[]> {
    const provider = this.getProvider(type, baseUrl);
    if (!provider) return [];
    return provider.listModels();
  }

  async chat(request: LLMRequest, onEvent: LLMStreamCallback): Promise<void> {
    const provider = this.getProvider(request.model.provider);
    if (!provider) throw new Error(`Provider not found: ${request.model.provider}. Add it via provider:add first.`);
    try {
      await provider.chat(request, onEvent);
    } catch (err: any) {
      onEvent({ type: 'error', error: err?.message ?? String(err) });
      throw err;
    }
  }

  async countTokens(messages: ChatMessage[], model: ModelInfo): Promise<number> {
    const provider = this.getProvider(model.provider);
    if (!provider) throw new Error(`Provider not found: ${model.provider}`);
    return provider.countTokens(messages, model);
  }

  async validateProvider(type: ProviderType, baseUrl?: string): Promise<boolean> {
    const provider = this.getProvider(type, baseUrl);
    if (!provider) return false;
    return provider.validateKey();
  }

  /**
   * Run a provider call with bounded retry on transient errors.
   * - Retries on network errors, 429 (rate-limited) and 5xx responses.
   * - Uses exponential backoff with jitter to avoid thundering herd.
   * - Does NOT retry on 4xx other than 429 (those are caller errors).
   *
   * The retry budget defaults to 3 attempts which matches the expectations
   * of the agent loop (long enough to ride out a transient outage, short
   * enough that the user is not stuck waiting on a hung call).
   */
  async withRetry<T>(
    op: () => Promise<T>,
    opts: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number; label?: string } = {},
  ): Promise<T> {
    const attempts = opts.attempts ?? 3
    const baseDelay = opts.baseDelayMs ?? 500
    const maxDelay = opts.maxDelayMs ?? 8_000
    const label = opts.label ?? 'llm-gateway'

    let lastErr: unknown
    for (let i = 0; i < attempts; i++) {
      try {
        return await op()
      } catch (err: any) {
        lastErr = err
        const status = err?.status ?? err?.statusCode ?? err?.response?.status
        const retriable =
          err?.code === 'ECONNRESET' ||
          err?.code === 'ETIMEDOUT' ||
          err?.code === 'ENOTFOUND' ||
          err?.code === 'EAI_AGAIN' ||
          status === 429 ||
          (typeof status === 'number' && status >= 500)
        if (!retriable || i === attempts - 1) break

        // Exponential backoff with full jitter
        const delay = Math.min(maxDelay, baseDelay * 2 ** i)
        const jitter = Math.random() * delay
        await new Promise((r) => setTimeout(r, jitter))
        if (process?.env?.NODE_ENV !== 'test') {
          // eslint-disable-next-line no-console
          console.warn(`[${label}] retrying (${i + 1}/${attempts}) after ${Math.round(jitter)}ms: ${err?.message ?? err}`)
        }
      }
    }
    throw lastErr
  }
}

export const llmGateway = new LLMGateway();
