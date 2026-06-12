import type { ChatMessage, ModelInfo, ThinkingLevel } from '../llm/types';
import { tokenCounter } from './TokenCounter';
import { estimateTokens } from '../utils/tokens';
import { isThinkingEnabled } from '../utils/thinking';

export interface ContextWindowState {
  model: ModelInfo;
  thinkingLevel: ThinkingLevel;
  messages: ChatMessage[];
  usedInputTokens: number;
  reservedOutputTokens: number;
  reservedThinkingTokens: number;
  totalBudget: number;
  availableTokens: number;
  utilizationPercent: number;
  isCompressed: boolean;
  compressionCount: number;
}

const OUTPUT_RESERVE_RATIO = 0.15;
const THINKING_RESERVE_EXTRA = 0.1;
const COMPRESSION_THRESHOLD = 0.90;
const COMPRESSION_TARGET = 0.65;
const PROTECT_RECENT_PAIRS = 6;

export class ContextWindow {
  private messages: ChatMessage[] = [];
  private usedTokens = 0;
  private compressionCount = 0;
  private isCompressed = false;

  constructor(
    private model: ModelInfo,
    private thinkingLevel: ThinkingLevel,
  ) {}

  switchModel(newModel: ModelInfo, newThinkingLevel?: ThinkingLevel): void {
    this.model = newModel;
    if (newThinkingLevel !== undefined) {
      this.thinkingLevel = newThinkingLevel;
    }
    this.recalculateTokens();
  }

  switchThinkingLevel(level: ThinkingLevel): void {
    this.thinkingLevel = level;
  }

  hydrateFromMessage(msg: ChatMessage): void {
    this.messages.push(msg)
    this.usedTokens += msg.tokenCount ?? 0
  }

  async addMessage(message: ChatMessage): Promise<void> {
    const counts = await tokenCounter.countAll([...this.messages, message], this.model);
    message.tokenCount = counts.get(message.id) ?? estimateTokens(message.rawText || JSON.stringify(message.content));
    this.messages.push(message);
    this.recalculateTokens();

    if (this.utilizationRatio() > COMPRESSION_THRESHOLD) {
      await this.compress();
    }
  }

  getMessages(): ChatMessage[] {
    return [...this.messages];
  }

  getMessagesForRequest(): ChatMessage[] {
    return this.messages.filter((m) => m.role !== 'system');
  }

  clearMessages(): void {
    this.messages = [];
    this.usedTokens = 0;
    this.compressionCount = 0;
    this.isCompressed = false;
  }

  getState(): ContextWindowState {
    const maxContext = this.model.capabilities.maxContextTokens;
    const outputReserve = Math.round(maxContext * OUTPUT_RESERVE_RATIO);
    const thinkingReserve = isThinkingEnabled(this.thinkingLevel, this.model)
      ? Math.round(maxContext * THINKING_RESERVE_EXTRA)
      : 0;
    const totalBudget = maxContext - outputReserve - thinkingReserve;
    const available = Math.max(0, totalBudget - this.usedTokens);
    const utilizationPercent = totalBudget > 0 ? (this.usedTokens / totalBudget) * 100 : 0;

    return {
      model: this.model,
      thinkingLevel: this.thinkingLevel,
      messages: [...this.messages],
      usedInputTokens: this.usedTokens,
      reservedOutputTokens: outputReserve,
      reservedThinkingTokens: thinkingReserve,
      totalBudget,
      availableTokens: available,
      utilizationPercent,
      isCompressed: this.isCompressed,
      compressionCount: this.compressionCount,
    };
  }

  private async compress(): Promise<void> {
    if (this.messages.length <= PROTECT_RECENT_PAIRS + 2) return;

    const protectStart = Math.max(0, this.messages.length - PROTECT_RECENT_PAIRS)
    const older = this.messages.slice(0, protectStart)
    const recent = this.messages.slice(protectStart)
    if (older.length === 0) return

    const summaryText = this.buildSummaryText(older);

    const summaryMessage: ChatMessage = {
      id: `summary-${Date.now()}`,
      role: 'system',
      content: [{ type: 'text', text: summaryText }],
      rawText: summaryText,
      timestamp: Date.now(),
      tokenCount: 0,
    };

    const counts = await tokenCounter.countAll([summaryMessage], this.model);
    summaryMessage.tokenCount = counts.get(summaryMessage.id) ?? estimateTokens(summaryText);

    this.messages = [summaryMessage, ...recent];
    this.recalculateTokens();
    this.isCompressed = true;
    this.compressionCount++;

    // If still over the target, drop oldest non-system messages in user/assistant pairs
    if (this.utilizationRatio() > COMPRESSION_TARGET) {
      let safety = 100
      while (safety-- > 0 && this.utilizationRatio() > COMPRESSION_TARGET) {
        const firstUserIdx = this.messages.findIndex((m) => m.role === 'user')
        if (firstUserIdx === -1) break

        const assistantIdx = this.messages.findIndex(
          (m, i) => i > firstUserIdx && m.role === 'assistant'
        )
        if (assistantIdx !== -1) {
          this.messages.splice(firstUserIdx, assistantIdx - firstUserIdx + 1)
        } else {
          this.messages.splice(firstUserIdx, 1)
        }
        this.recalculateTokens()
        if (this.messages.length < 2) break
      }
    }
  }

  private buildSummaryText(messages: ChatMessage[]): string {
    const parts: string[] = ['[Earlier conversation summary]']
    for (const msg of messages) {
      if (msg.role === 'system') continue
      const label = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : 'Tool'
      if (msg.content && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_use') {
            parts.push(`[${label} → ${block.toolName}(${JSON.stringify(block.toolInput).slice(0, 200)})]`)
          } else if (block.type === 'tool_result') {
            const text = typeof block.toolResultContent === 'string'
              ? block.toolResultContent
              : JSON.stringify(block.toolResultContent)
            parts.push(`[${label} ← ${text.slice(0, 500)}]`)
          } else if (block.type === 'text' && block.text) {
            parts.push(`${label}: ${block.text.slice(0, 500)}`)
          } else if (block.type === 'thinking' && block.text) {
            parts.push(`${label} thought: ${block.text.slice(0, 300)}`)
          }
        }
      } else {
        parts.push(`${label}: ${(msg.rawText ?? '').slice(0, 500)}`)
      }
    }
    return parts.join('\n')
  }

  private utilizationRatio(): number {
    const state = this.getState();
    return state.totalBudget > 0 ? this.usedTokens / state.totalBudget : 0;
  }

  private recalculateTokens(): void {
    this.usedTokens = this.messages.reduce((sum, m) => sum + (m.tokenCount ?? 0), 0);
  }
}
