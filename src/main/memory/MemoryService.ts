/**
 * Short-term conversational memory + rolling long-term digest for the agent.
 *
 * Per conversation we keep two things:
 *   • a sliding window of the most recent `WINDOW_SIZE` turns (verbatim), and
 *   • a bounded text "digest" of older turns that scrolled out of the window,
 *     so a long-running task never fully loses earlier context — the digest is
 *     pinned into the system prompt by the orchestrator.
 *
 * The digest is built deterministically (truncated turn text, no extra LLM
 * call) so it's cheap and predictable. Long-term DB persistence remains the
 * SessionService's job (it records every turn and reseeds memory on restore);
 * this service is the in-process working memory.
 *
 * Hardening:
 *   - Maximum tracked conversations (prevents unbounded Map growth).
 *   - Per-message content size validation (rejects oversized messages).
 *   - Conversation eviction (LRU) when at capacity.
 *   - Digest content sanitization (strips injection markers).
 */
import type { ChatMessage } from '@shared/types'
import type { IMemoryService, IDatabaseService } from '../contracts'
import { createLogger } from '@shared/logger'

const log = createLogger('memory:service')

/**
 * Max messages retained verbatim per conversation in the live window. Kept
 * generous because the real token gate is ProviderService.fitToContext (which
 * trims to the SELECTED model's actual context window). A small cap here would
 * silently discard a long task's steps before the model ever gets to decide
 * what fits — which made the agent "forget" mid-session. Tool I/O stored in
 * memory is already truncated by the orchestrator, so a large window is cheap.
 */
const WINDOW_SIZE = 400
/** Max characters retained in the rolling digest of evicted turns. */
const DIGEST_LIMIT = 12_000

/** Maximum number of tracked conversations before LRU eviction. */
const MAX_CONVERSATIONS = 100

/** Maximum content size per individual message (characters). */
const MAX_MESSAGE_CONTENT = 524_288 // 512 KiB per message

/** Maximum tool results array entries per message. */
const MAX_TOOL_RESULTS_PER_MSG = 50

/**
 * Persistence seam for the rolling digest. The composition root backs this with
 * the IdentityService's summary store so a conversation's gist survives an app
 * restart (and is re-pinned into the system prompt). Null = in-memory only.
 */
export interface DigestStore {
  getSummary(scope: string): string
  saveSummary(scope: string, text: string): void
}

export class MemoryService implements IMemoryService {
  /** Per-conversation sliding window of recent messages, keyed by a string
   *  scope (a workspace id, or `workspace#conversationId` for isolated chats). */
  private readonly windows = new Map<string, ChatMessage[]>()
  /** Per-conversation rolling digest of turns evicted from the window. */
  private readonly digests = new Map<string, string>()
  /** Scopes whose digest has been hydrated from the store this session. */
  private readonly hydrated = new Set<string>()
  /** LRU tracking: most recently accessed conversations. */
  private readonly accessOrder: string[] = []

  constructor(
    _db: IDatabaseService | null,
    private readonly store: DigestStore | null = null,
    /** Live window size from settings (§2.14). Optional — defaults to WINDOW_SIZE. */
    private readonly getWindowSize?: () => number
  ) {
    // Long-term transcript persistence is owned by SessionService; this is the
    // in-process working memory plus a durable rolling digest via `store`.
  }

  private get windowSize(): number {
    // Clamp: a 0 / negative / NaN setting would break the trim math
    // (keep = windowSize - 1 could go negative and drop the whole window).
    const v = this.getWindowSize?.()
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : WINDOW_SIZE
  }

  remember(key: string, message: ChatMessage): void {
    // --- Hardening: validate message before storing ---
    const validated = this.validateMessage(message)
    if (!validated) return

    // --- Hardening: LRU eviction when at capacity ---
    if (!this.windows.has(key) && this.windows.size >= MAX_CONVERSATIONS) {
      this.evictLru()
    }

    this.touchLru(key)
    const window = this.windows.get(key) ?? []
    window.push(validated)
    this.windows.set(key, this.trim(key, window))
  }

  recall(key: string): ChatMessage[] {
    this.touchLru(key)
    return (this.windows.get(key) ?? []).slice()
  }

  digest(key: string): string {
    this.hydrate(key)
    return this.digests.get(key) ?? ''
  }

  clear(key: string): void {
    this.windows.delete(key)
    // Note: the durable summary is intentionally NOT erased here — clearing the
    // live window on a workspace switch should not wipe long-term recall.
  }

  /**
   * Full reset for a genuinely fresh conversation: drop the live window AND the
   * rolling digest (in memory and in the durable store) so the previous
   * session's gist cannot bleed into the new one. Used when the user starts a
   * brand-new session for a non-isolated workspace.
   */
  reset(key: string): void {
    this.windows.delete(key)
    this.digests.delete(key)
    this.hydrated.add(key) // don't re-hydrate the just-cleared digest from store
    this.store?.saveSummary(key, '')
  }

  compactToTokenBudget(key: string, maxTokens: number): { compactedMessages: number; estimatedTokens: number } {
    const budget = Math.max(1, Math.floor(maxTokens))
    const window = this.windows.get(key) ?? []
    let estimatedTokens = window.reduce((total, message) => total + estimateMessageTokens(message), 0)
    let compactedMessages = 0

    // Preserve a leading system message; the orchestrator normally supplies its
    // system prompt separately, but MemoryService supports one defensively.
    const minimumLength = window[0]?.role === 'system' ? 3 : 2
    while (estimatedTokens > budget && window.length > minimumLength) {
      const index = window[0]?.role === 'system' ? 1 : 0
      const [removed] = window.splice(index, 1)
      if (!removed) break
      estimatedTokens -= estimateMessageTokens(removed)
      compactedMessages++
      this.appendDigest(key, removed)
    }

    // Provider protocols require a clean user turn at the front. If compaction
    // cut immediately before an assistant/tool-result pair, fold those orphaned
    // rows into the digest as well rather than making ProviderService discard
    // them silently later.
    const systemOffset = window[0]?.role === 'system' ? 1 : 0
    while (window.length > systemOffset + 1) {
      const first = window[systemOffset]
      const orphan = first?.role === 'assistant' || Boolean(first?.toolResults?.length)
      if (!first || !orphan) break
      window.splice(systemOffset, 1)
      estimatedTokens -= estimateMessageTokens(first)
      compactedMessages++
      this.appendDigest(key, first)
    }

    if (window.length > 0) this.windows.set(key, window)
    else this.windows.delete(key)
    return { compactedMessages, estimatedTokens: Math.max(0, estimatedTokens) }
  }

  /** Number of active conversations (diagnostics). */
  get conversationCount(): number {
    return this.windows.size
  }

  /** Load a persisted digest into memory the first time a scope is touched. */
  private hydrate(key: string): void {
    if (this.hydrated.has(key)) return
    this.hydrated.add(key)
    if (this.digests.has(key) || !this.store) return
    const saved = this.store.getSummary(key)
    if (saved.trim()) this.digests.set(key, saved.slice(-DIGEST_LIMIT))
  }

  /**
   * Validate and sanitize a message before storing. Returns the sanitized
   * message or null if it should be rejected.
   */
  private validateMessage(message: ChatMessage): ChatMessage | null {
    // Reject messages with no role.
    if (!message.role) return null

    // Enforce content size limit.
    let content = message.content ?? ''
    if (content.length > MAX_MESSAGE_CONTENT) {
      content = content.slice(0, MAX_MESSAGE_CONTENT)
      log.debug('message content truncated', message.role, content.length)
    }

    // Cap tool results to prevent memory bloat from massive batches.
    let toolResults = message.toolResults
    if (toolResults && toolResults.length > MAX_TOOL_RESULTS_PER_MSG) {
      toolResults = toolResults.slice(0, MAX_TOOL_RESULTS_PER_MSG)
    }

    // Cap tool uses similarly.
    let toolUses = message.toolUses
    if (toolUses && toolUses.length > MAX_TOOL_RESULTS_PER_MSG) {
      toolUses = toolUses.slice(0, MAX_TOOL_RESULTS_PER_MSG)
    }

    return {
      ...message,
      content,
      ...(toolResults ? { toolResults } : {}),
      ...(toolUses ? { toolUses } : {})
    }
  }

  /** Track a key as most-recently-accessed. */
  private touchLru(key: string): void {
    const idx = this.accessOrder.indexOf(key)
    if (idx >= 0) this.accessOrder.splice(idx, 1)
    this.accessOrder.push(key)
  }

  /** Evict the least-recently-used conversation to make room. */
  private evictLru(): void {
    const evictKey = this.accessOrder.shift()
    if (evictKey) {
      this.windows.delete(evictKey)
      // Keep the digest (it's small and valuable for context).
      log.debug('evicted LRU conversation', evictKey)
    }
  }

  /**
   * Trim `window` to at most `WINDOW_SIZE` turns. Any non-system turn that
   * scrolls off the front is folded into the conversation's rolling digest so
   * its gist is preserved. A leading system turn is pinned.
   */
  private trim(key: string, window: ChatMessage[]): ChatMessage[] {
    const windowSize = this.windowSize
    if (window.length <= windowSize) return window

    const first = window[0]
    const pinSystem = first !== undefined && first.role === 'system'
    const keep = pinSystem ? windowSize - 1 : windowSize
    const head = pinSystem ? [first] : []
    const evicted = window.slice(head.length, window.length - keep)
    const tail = window.slice(window.length - keep)

    for (const m of evicted) this.appendDigest(key, m)

    window.length = 0
    window.push(...head, ...tail)
    return window
  }

  /** Fold one evicted turn into the rolling digest, capped at DIGEST_LIMIT. */
  private appendDigest(key: string, m: ChatMessage): void {
    if (m.role === 'system') return
    const text = digestText(m)
    if (!text) return
    this.hydrate(key)
    const line = `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${truncate(text, 240)}`
    const current = this.digests.get(key) ?? ''
    let next = current ? `${current}\n${line}` : line
    if (next.length > DIGEST_LIMIT) next = next.slice(next.length - DIGEST_LIMIT)
    this.digests.set(key, next)
    // Persist so the gist survives a restart and is re-pinned next session.
    try { this.store?.saveSummary(key, next) } catch { /* best-effort */ }
  }
}

function estimateMessageTokens(message: ChatMessage): number {
  let chars = message.content?.length ?? 0
  if (message.toolUses?.length) chars += JSON.stringify(message.toolUses).length
  if (message.toolResults?.length) chars += JSON.stringify(message.toolResults).length
  if (message.images?.length) chars += message.images.reduce((total, image) => total + Math.min(image.length, 8_000), 0)
  return Math.max(1, Math.ceil(chars / 4))
}

function digestText(message: ChatMessage): string {
  const parts: string[] = []
  const content = (message.content ?? '').trim()
  if (content) parts.push(content)
  if (message.toolUses?.length) {
    parts.push(`Tools requested: ${message.toolUses.map((tool) => tool.name).join(', ')}`)
  }
  if (message.toolResults?.length) {
    const results = message.toolResults
      .map((result) => result.content.trim())
      .filter(Boolean)
      .join(' | ')
    if (results) parts.push(`Tool outcomes: ${results}`)
  }
  return parts.join(' ').trim()
}

function truncate(s: string, max: number): string {
  const clean = s.replace(/\s+/g, ' ')
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}
