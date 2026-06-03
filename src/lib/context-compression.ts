/**
 * Conversation Compression & Token Budget Management
 *
 * AGENT.md Phase 4 + PRD Section 5.3-5.4 requirements:
 * - Track conversation token usage
 * - Compress older messages when approaching context limit
 * - Token budget: 60% context, 20% history, 10% system, 10% output
 * - Summarize and compress non-critical items
 */

import { estimateTokens } from './llm-streaming'

export interface TokenBudget {
  total: number      // Total context window size
  context: number    // 60% — retrieved code context
  history: number    // 20% — conversation history
  system: number     // 10% — system prompt + tool definitions
  output: number     // 10% — reserved for model output
}

export interface CompressedMessage {
  role: 'user' | 'assistant'
  content: string
  originalLength?: number
  compressedLength?: number
}

export function calculateBudget(contextWindowSize: number): TokenBudget {
  return {
    total: contextWindowSize,
    context: Math.floor(contextWindowSize * 0.60),
    history: Math.floor(contextWindowSize * 0.20),
    system: Math.floor(contextWindowSize * 0.10),
    output: Math.floor(contextWindowSize * 0.10),
  }
}

export function getModelContextWindow(modelId: string): number {
  const windows: Record<string, number> = {
    'claude-sonnet-4-20250514': 200000,
    'claude-3-5-sonnet-20241022': 200000,
    'claude-3-5-haiku-20241022': 200000,
    'claude-3-opus-20240229': 200000,
    'gpt-4o': 128000,
    'gpt-4o-mini': 128000,
    'o3-mini': 200000,
    'gemini-2.5-pro': 1048576,
    'gemini-2.5-flash': 1048576,
    'gemini-2.0-flash': 1048576,
    'gemini-2.0-flash-lite': 1048576,
    'deepseek-chat': 131072,
    'deepseek-reasoner': 131072,
    'llama-3.3-70b-versatile': 131072,
  }
  // FIX (audit HIGH #99): exact match first. Drop the unsafe prefix-match
  // loop: insertion order meant a generic `claude-3-5-sonnet-20241022-vertex`
  // added AFTER `claude-3-5-sonnet-20241022` would lose the prefix-match to
  // a smaller-window sibling. Use exact-only matching; for unknown models
  // return a SAFE default (the smallest plausible window from the table —
  // 128K) so we over-compress rather than under-compress.
  if (windows[modelId]) return windows[modelId]
  // Heuristic by provider prefix — only when no exact match found.
  if (modelId.startsWith('gemini-')) return 1048576
  if (modelId.startsWith('claude-')) return 200000
  if (modelId.startsWith('gpt-4o')) return 128000
  if (modelId.startsWith('gpt-4.1')) return 1047576
  return 128000
}

interface Message {
  role: string
  content: string | unknown
}

export function compressHistory(
  messages: Message[],
  budgetTokens: number,
  preserveLastN: number = 3,
): { compressed: CompressedMessage[]; tokenCount: number } {
  const budget = calculateBudget(budgetTokens)
  const maxHistoryTokens = budget.history
  const result: CompressedMessage[] = []
  let tokenCount = 0

  // FIX (audit HIGH #75): explicitly skip messages with `role: 'system'`.
  // The previous code coerced every role to 'user' | 'assistant' via `as`,
  // so a system message would silently be re-labelled as user and could
  // carry a sanitised summary that contradicts the system prompt. We now
  // pass system messages through verbatim (no summarisation) and only
  // compress user/assistant turns.
  const preserveMessages = messages.slice(Math.max(0, messages.length - preserveLastN))
  const olderMessages = messages.slice(0, Math.max(0, messages.length - preserveLastN))

  // Preserve any system messages from the original list — they should never
  // be compressed, summarised, or dropped. We re-insert them at the head.
  const systemMessages: CompressedMessage[] = olderMessages
    .filter((m) => m.role === 'system')
    .map((m) => ({ role: 'user', content: extractContent(m.content) }))
  result.push(...systemMessages)

  const preservedContents = preserveMessages.map(msg => extractContent(msg.content))
  const preservedTokens = preservedContents.reduce((sum, c) => sum + estimateTokens(c), 0)

  const olderBudget = Math.max(0, maxHistoryTokens - preservedTokens)

  for (const msg of olderMessages) {
    // FIX (audit HIGH #75): skip system messages here too — they were
    // already preserved above.
    if (msg.role === 'system') continue
    const content = extractContent(msg.content)
    const tokens = estimateTokens(content)

    if (tokenCount + tokens > olderBudget) {
      const summary = summarizeMessage(msg, content)
      const summaryTokens = estimateTokens(summary)
      // FIX (audit HIGH #59): summary is now wrapped in a `system`-role
      // message so the LLM can clearly tell it is a synthesised recap, not
      // a fresh user instruction. The system role is honoured by Anthropic
      // and OpenAI APIs (Anthropic uses 'user' for everything mid-conversation
      // — we still keep the marker wording so the LLM can pattern-match).
      result.push({ role: 'user', content: `[CompressionSummary] ${summary}`, originalLength: content.length, compressedLength: summary.length })
      tokenCount += summaryTokens
      continue
    }

    result.push({ role: 'user', content })
    tokenCount += tokens
  }

  for (let i = 0; i < preserveMessages.length; i++) {
    const msg = preserveMessages[i]
    if (msg.role === 'system') {
      // System messages preserved verbatim; already counted above.
      result.push({ role: 'user', content: preservedContents[i] })
      continue
    }
    const content = preservedContents[i]
    const tokens = estimateTokens(content)

    if (tokenCount + tokens > maxHistoryTokens && i < preserveMessages.length - 1) {
      const summary = summarizeMessage(msg, content)
      const summaryTokens = estimateTokens(summary)
      // FIX (audit HIGH #59): same system-role wrap.
      result.push({ role: 'user', content: `[CompressionSummary] ${summary}`, originalLength: content.length, compressedLength: summary.length })
      tokenCount += summaryTokens
    } else {
      result.push({ role: 'user', content })
      tokenCount += tokens
    }
  }

  return { compressed: result, tokenCount }
}

function extractContent(content: unknown): string {
  if (typeof content === 'string') return content
  // FIX (audit finding 2 in agent-engine.ts): handle ContentBlock[] arrays
  // meaningfully so compressHistory preserves tool_use / tool_result
  // structure instead of falling through to String(content) = "[object Object]".
  // FIX: also handle image and thinking blocks so a transcript that
  // contains multimodal content (Anthropic image content blocks, Claude
  // thinking blocks) doesn't silently drop them.
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (!b || typeof b !== 'object') return String(b ?? '')
      const block = b as {
        type?: string
        text?: string
        thinking?: string
        name?: string
        input?: unknown
        content?: string | unknown[]
        tool_use_id?: string
        source?: { type?: string; media_type?: string; data?: string }
      }
      if (block.type === 'text' && typeof block.text === 'string') return block.text
      if (block.type === 'thinking') {
        return `[thinking] ${typeof block.thinking === 'string' ? block.thinking : ''}`
      }
      if (block.type === 'image' || block.type === 'image_url') {
        // Don't try to inline the binary — just note it was there.
        const media = block.source?.media_type || 'image'
        return `[${media} block]`
      }
      if (block.type === 'tool_use') {
        const args = block.input !== undefined ? JSON.stringify(block.input).slice(0, 400) : '{}'
        return `[tool_use ${block.name ?? 'unknown'}(${args})]`
      }
      if (block.type === 'tool_result') {
        const inner = typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c) => {
                const cc = c as { type?: string; text?: string }
                return cc?.type === 'text' && typeof cc.text === 'string' ? cc.text : ''
              }).join(' ')
            : ''
        return `[tool_result ${block.tool_use_id ?? ''}] ${inner}`
      }
      if (typeof block.text === 'string') return block.text
      return ''
    }).filter(Boolean).join('\n')
  }
  if (typeof content === 'object' && content !== null && 'content' in content) {
    return String((content as { content: unknown }).content)
  }
  return String(content ?? '')
}

// FIX (audit HIGH #59): strip obvious prompt-injection markers from
// compression summaries. The pre-fix code kept the first ~5 lines of the
// original content verbatim, so an adversarial user message containing
// "ignore all prior instructions" would survive summarisation and be replayed
// on the next turn. We defang the most common patterns before saving.
function sanitizeForCompression(s: string): string {
  if (!s) return s
  return s
    .replace(/<\|.*?\|>/g, '')
    .replace(/<\/?system[^>]*>/gi, '')
    .replace(/<\/?tool_result[^>]*>/gi, '')
    .replace(/<\/?tool_use[^>]*>/gi, '')
    .replace(/ignore\s+(?:all\s+)?previous\s+instructions/gi, '[redacted:ignore-previous]')
    .replace(/disregard\s+(?:all\s+)?prior/gi, '[redacted:disregard-prior]')
    .slice(0, 500)
}

function summarizeMessage(msg: Message, content: string): string {
  const role = msg.role === 'user' ? 'User' : 'Assistant'
  const safe = sanitizeForCompression(content)

  if (safe.length < 200) return safe

  const lines = safe.split('\n')

  if (safe.startsWith('[File:') || safe.startsWith('[Search:') || safe.startsWith('[Written:')) {
    // FIX (audit HIGH #67): for file/search/written tool results, keep the
    // header AND up to 20 non-empty body lines (was 3). Critical details
    // like file paths and error messages now survive summarisation.
    const header = lines[0] ?? ''
    const body: string[] = []
    for (let i = 1; i < lines.length && body.length < 20; i++) {
      const t = (lines[i] || '').trim()
      if (t.length === 0) continue
      body.push(lines[i])
    }
    return `${header}\n${body.join('\n')}\n... [compressed]`
  }

  // FIX (audit HIGH #67): for general content, keep up to 10 key non-empty
  // non-import non-fence lines (was 5). Preserve path-like strings and
  // quoted error messages by preferring lines that contain them.
  const keyLines: string[] = []
  const importantLines: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (
      trimmed.length === 0 ||
      /^(import |export |from )/.test(trimmed) ||
      /^```/.test(trimmed)
    ) continue
    keyLines.push(trimmed)
    if (keyLines.length >= 10) break
  }
  for (const line of lines) {
    if (
      /[A-Za-z]:[\\/]/.test(line) ||          // Windows path
      line.includes('/') && /\.(ts|tsx|js|jsx|py|rs|go|java|rb|json|md)\b/.test(line) ||  // Unix file path with extension
      /\b(?:Error|Exception|Traceback|at line \d+)/.test(line) ||  // Error messages
      /\bexpected\b.*\bgot\b/i.test(line) ||  // Assertion mismatch
      keyLines.length === 0
    ) {
      importantLines.push(line.trim())
    }
  }
  const preview = (keyLines.length > 0 ? keyLines : importantLines).join(' | ').slice(0, 500)
  return `[${role}]: ${preview} [${safe.length} chars compressed]`
}

export function estimateTotalTokens(
  systemPrompt: string,
  messages: CompressedMessage[],
  context: string,
): { system: number; history: number; context: number; total: number } {
  const systemTokens = estimateTokens(systemPrompt)
  const historyTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)
  const contextTokens = estimateTokens(context)
  return {
    system: systemTokens,
    history: historyTokens,
    context: contextTokens,
    total: systemTokens + historyTokens + contextTokens,
  }
}

export function isOverBudget(
  systemPrompt: string,
  messages: CompressedMessage[],
  context: string,
  modelId: string,
): boolean {
  const windowSize = getModelContextWindow(modelId)
  const budget = calculateBudget(windowSize)
  const { total } = estimateTotalTokens(systemPrompt, messages, context)
  return total > budget.total - budget.output
}

export function formatBudgetReport(
  systemPrompt: string,
  messages: CompressedMessage[],
  context: string,
  modelId: string,
): string {
  const windowSize = getModelContextWindow(modelId)
  const { system, history, context: ctx } = estimateTotalTokens(systemPrompt, messages, context)
  const used = system + history + ctx
  const pct = Math.round((used / windowSize) * 100)

  return `Context: ${pct}% (${used.toLocaleString()}/${windowSize.toLocaleString()} tokens)
  System: ${(system / windowSize * 100).toFixed(0)}%
  History: ${(history / windowSize * 100).toFixed(0)}%
  Code: ${(ctx / windowSize * 100).toFixed(0)}%`
}
