import type { MessageParam, TextBlock, ToolUseBlock, ToolResultBlock } from '../../provider/types'

const MAX_TOKENS = 100_000
const MAX_MESSAGES = 100
const APPROX_CHARS_PER_TOKEN = 4

/**
 * Sliding-window memory for the conversation. Keeps the first user message
 * (the original task) and the last N turns, trimming from the middle when the
 * token budget is exceeded. Never drops the first message or the last 2 turns.
 */
export class ShortTermMemory {
  private messages: MessageParam[] = []

  getMessages(): MessageParam[] {
    return [...this.messages]
  }

  addUser(text: string): void {
    this.messages.push({ role: 'user', content: text })
    this.trim()
  }

  addAssistant(content: Array<TextBlock | ToolUseBlock>): void {
    this.messages.push({ role: 'assistant', content })
    this.trim()
  }

  addToolResults(results: ToolResultBlock[]): void {
    this.messages.push({ role: 'user', content: results })
    this.trim()
  }

  clear(): void {
    this.messages = []
  }

  private trim(): void {
    if (this.messages.length <= 4) return
    // Cap message count first — prevents unbounded array growth with tiny messages.
    while (this.messages.length > MAX_MESSAGES) {
      this.messages.splice(2, 1)
    }
    let totalChars = this.estimateTokens()
    while (totalChars > MAX_TOKENS && this.messages.length > 4) {
      const removed = this.messages.splice(2, 1)
      if (removed[0]) totalChars -= this.countChars(removed[0])
    }
  }

  private estimateTokens(): number {
    return Math.ceil(this.messages.reduce((sum, m) => sum + this.countChars(m), 0) / APPROX_CHARS_PER_TOKEN)
  }

  private countChars(msg: MessageParam): number {
    if (typeof msg.content === 'string') return msg.content.length
    return msg.content.reduce((sum, block) => {
      if (block.type === 'text') return sum + block.text.length
      if (block.type === 'tool_use') return sum + JSON.stringify(block.input).length + 100
      if (block.type === 'tool_result') {
        if (typeof block.content === 'string') return sum + block.content.length
        return sum + block.content.reduce((s, b) => s + (b.type === 'text' ? b.text.length : 500), 0)
      }
      return sum + 200
    }, 0)
  }
}
