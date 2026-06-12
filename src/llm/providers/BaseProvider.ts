import type {
  ProviderType,
  ModelInfo,
  ChatMessage,
  LLMRequest,
  LLMStreamCallback,
  ThinkingLevel,
  ILLMProvider,
} from '../types';
import { getThinkingBudgetTokens } from '../../utils/thinking';

export abstract class BaseProvider implements ILLMProvider {
  abstract readonly type: ProviderType;
  abstract listModels(): Promise<ModelInfo[]>;
  abstract chat(request: LLMRequest, onEvent: LLMStreamCallback): Promise<void>;
  abstract countTokens(messages: ChatMessage[], model: ModelInfo): Promise<number>;
  abstract validateKey(): Promise<boolean>;

  protected thinkingBudgetTokens(level: ThinkingLevel, model: ModelInfo): number | undefined {
    return getThinkingBudgetTokens(level, model);
  }

  protected messagesToText(messages: ChatMessage[]): string {
    return messages
      .map((m) => {
        const role = m.role;
        const text = m.content
          .map((c) => {
            if (c.type === 'text' || c.type === 'thinking') return c.text ?? '';
            if (c.type === 'tool_use') return `[Tool: ${c.toolName}(${JSON.stringify(c.toolInput)})]`;
            if (c.type === 'tool_result') {
              const content = typeof c.toolResultContent === 'string' ? c.toolResultContent : JSON.stringify(c.toolResultContent);
              return `[Tool result: ${content}]`;
            }
            return '';
          })
          .join('\n');
        return `${role}: ${text}`;
      })
      .join('\n\n');
  }
}
