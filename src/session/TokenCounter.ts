import type { ChatMessage, ModelInfo } from '../llm/types';
import { llmGateway } from '../llm/LLMGateway';
import { estimateTokens } from '../utils/tokens';

export class TokenCounter {
  private cache = new Map<string, number>();

  private cacheKey(message: ChatMessage, model: ModelInfo): string {
    return `${model.id}:${message.id}:${message.rawText.length}:${message.content.length}`;
  }

  private contentLength(message: ChatMessage): number {
    if (message.rawText && message.rawText.length > 0) return message.rawText.length
    if (message.content && Array.isArray(message.content)) {
      return message.content.reduce((s, b) => s + JSON.stringify(b).length, 0)
    }
    return 0
  }

  async count(message: ChatMessage, model: ModelInfo): Promise<number> {
    const key = this.cacheKey(message, model);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    let tokenCount: number;
    try {
      tokenCount = await llmGateway.countTokens([message], model);
    } catch {
      tokenCount = this.estimateSync(message);
    }

    this.cache.set(key, tokenCount);
    return tokenCount;
  }

  async countAll(messages: ChatMessage[], model: ModelInfo): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const uncached: ChatMessage[] = [];

    for (const msg of messages) {
      const key = this.cacheKey(msg, model);
      const cached = this.cache.get(key);
      if (cached !== undefined) {
        result.set(msg.id, cached);
      } else {
        uncached.push(msg);
        result.set(msg.id, 0);
      }
    }

    if (uncached.length === 0) return result;

    let batchTotal: number;
    try {
      batchTotal = await llmGateway.countTokens(uncached, model);
    } catch {
      for (const msg of uncached) {
        const est = this.estimateSync(msg);
        result.set(msg.id, est);
        this.cache.set(this.cacheKey(msg, model), est);
      }
      return result;
    }

    const totalChars = uncached.reduce((sum, m) => sum + Math.max(1, this.contentLength(m)), 0);
    let distributed = 0;

    for (let i = 0; i < uncached.length; i++) {
      const msg = uncached[i];
      const msgChars = Math.max(1, this.contentLength(msg));
      const ratio = msgChars / totalChars;
      let tokens: number;

      if (i === uncached.length - 1) {
        tokens = Math.max(0, batchTotal - distributed);
      } else {
        tokens = Math.round(ratio * batchTotal);
        distributed += tokens;
      }

      this.cache.set(this.cacheKey(msg, model), tokens);
      result.set(msg.id, tokens);
    }

    return result;
  }

  estimateSync(message: ChatMessage): number {
    return estimateTokens(message.rawText || JSON.stringify(message.content));
  }

  clear(): void {
    this.cache.clear();
  }
}

export const tokenCounter = new TokenCounter();
