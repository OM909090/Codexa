/**
 * Short-term conversational memory + a STRUCTURED rolling digest for the agent.
 *
 * Per conversation we keep two things:
 *   • a sliding window of the most recent turns (verbatim), and
 *   • a bounded, section-structured "digest" of older turns that scrolled out of
 *     the window, so a long-running task never fully loses earlier context — the
 *     digest is pinned into the system prompt by the orchestrator.
 *
 * The digest is an ANCHORED ITERATIVE SUMMARY (context-compression skill): it is
 * built incrementally from the turns that get evicted, and every fact lands in a
 * fixed section — Session intent / Files touched / Tools used / Decisions /
 * Recent activity / Next steps. Explicit sections act as a checklist so the
 * artifact trail (which files/tools were involved) survives instead of being
 * silently dropped into prose. It is deterministic (no extra LLM call), so it is
 * cheap and predictable. Long-term DB persistence remains SessionService's job;
 * this service is the in-process working memory.
 *
 * Hardening: max tracked conversations (LRU), per-message size validation,
 * digest bounded by a token budget (via the shared TokenService), best-effort
 * durable persistence through the injected {@link DigestStore}.
 */
import type { ChatMessage } from '@shared/types'
import { report } from '../core/ErrorReporter'
import type { IMemoryService, IDatabaseService } from '../contracts'
import { tokenService } from '../provider/TokenService'
import { createLogger } from '@shared/logger'

const log = createLogger('memory:service')

/**
 * Max messages retained verbatim per conversation in the live window. Kept
 * generous because the real token gate is ProviderService.fitToContext (which
 * trims to the SELECTED model's actual context window). A small cap here would
 * silently discard a long task's steps before the model ever gets to decide
 * what fits. Tool I/O stored in memory is already truncated by the orchestrator.
 */
const WINDOW_SIZE = 400

/** Token budget for the rendered digest (via TokenService). The digest is
 *  pinned every turn, so it stays small; older activity is dropped first. */
const DIGEST_TOKEN_BUDGET = 1_200
/** Hard character backstop so a pathological render can never grow unbounded. */
const DIGEST_CHAR_LIMIT = 12_000

/** Maximum number of tracked conversations before LRU eviction. */
const MAX_CONVERSATIONS = 100
/** Maximum content size per individual message (characters). */
const MAX_MESSAGE_CONTENT = 524_288 // 512 KiB per message
/** Maximum tool results/uses array entries retained per message. */
const MAX_TOOL_RESULTS_PER_MSG = 50

/** Per-section caps for the structured digest state (bound growth + tokens). */
const MAX_FILES = 40
const MAX_TOOLS = 24
const MAX_DECISIONS = 10
const MAX_ACTIVITY = 16
const MAX_NEXT_STEPS = 8

/** Tool-input keys that name a filesystem path (artifact-trail extraction). */
const PATH_ARG_KEYS = ['path', 'file', 'filePath', 'filename', 'source', 'src', 'destination', 'dest', 'dir', 'directory', 'paths', 'files']

/**
 * Persistence seam for the rolling digest. The composition root backs this with
 * the IdentityService's summary store so a conversation's gist survives an app
 * restart (and is re-pinned into the system prompt). Null = in-memory only.
 */
export interface DigestStore {
  getSummary(scope: string): string
  saveSummary(scope: string, text: string): void
  /**
   * Erase a scope's persisted digest. Optional so an older/simpler store still
   * satisfies the interface; `reset()` degrades to blanking in memory only when
   * it is absent.
   */
  deleteSummary?(scope: string): void
}

/** Structured, incrementally-merged digest for one conversation scope. */
interface DigestState {
  /** A prior (pre-restart) digest kept verbatim as a preamble, once. */
  carryover?: string
  /** The task's goal — the first user turn seen (a protected early-turn fact). */
  intent: string
  /** Verbatim file paths touched by tools (artifact trail). */
  files: string[]
  /** Tool names used. */
  tools: string[]
  /** Decision-like assistant statements. */
  decisions: string[]
  /** Rolling compact log of the most recent evicted turns. */
  activity: string[]
  /** Next-step-like assistant statements. */
  nextSteps: string[]
}

export class MemoryService implements IMemoryService {
  /** Per-conversation sliding window of recent messages, keyed by a string
   *  scope (a workspace id, or `workspace#conversationId` for isolated chats). */
  private readonly windows = new Map<string, ChatMessage[]>()
  /** Canonical rendered digest string per scope (what {@link digest} returns
   *  and what is persisted). Set either by hydration (raw store text) or by an
   *  incremental render from {@link states}. */
  private readonly digests = new Map<string, string>()
  /** Structured digest accumulators, populated as turns are evicted. */
  private readonly states = new Map<string, DigestState>()
  /** Scopes whose digest has been hydrated from the store this session. */
  private readonly hydrated = new Set<string>()
  /** LRU tracking: most recently accessed conversations. */
  private readonly accessOrder: string[] = []

  constructor(
    _db: IDatabaseService | null,
    private readonly store: DigestStore | null = null,
    /** Live window size from settings. Optional — defaults to WINDOW_SIZE. */
    private readonly getWindowSize?: () => number
  ) {
    // Long-term transcript persistence is owned by SessionService; this is the
    // in-process working memory plus a durable structured digest via `store`.
  }

  private get windowSize(): number {
    const v = this.getWindowSize?.()
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : WINDOW_SIZE
  }

  remember(key: string, message: ChatMessage): void {
    const validated = this.validateMessage(message)
    if (!validated) return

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
    // Note: the durable digest is intentionally NOT erased here — clearing the
    // live window on a workspace switch should not wipe long-term recall.
  }

  /**
   * Full reset for a genuinely fresh conversation: drop the live window AND the
   * rolling digest (in memory and in the durable store) so the previous
   * session's gist cannot bleed into the new one.
   */
  reset(key: string): void {
    this.windows.delete(key)
    this.digests.delete(key)
    this.states.delete(key)
    this.hydrated.add(key) // don't re-hydrate the just-cleared digest from store
    // DELETE the persisted digest rather than saving an empty one: `saveSummary`
    // ignores blank text (so a transient empty digest can't wipe a good one), so
    // the old `saveSummary(key, '')` was a no-op and the file survived a reset.
    // The in-memory state was cleared but the NEXT PROCESS re-hydrated the
    // previous conversation's gist into a supposedly fresh session.
    if (this.store?.deleteSummary) this.store.deleteSummary(key)
    else this.store?.saveSummary(key, '')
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
    if (saved.trim()) this.digests.set(key, saved.slice(-DIGEST_CHAR_LIMIT))
  }

  /** Validate and sanitize a message before storing (or null to reject). */
  private validateMessage(message: ChatMessage): ChatMessage | null {
    if (!message.role) return null

    let content = message.content ?? ''
    if (content.length > MAX_MESSAGE_CONTENT) {
      content = content.slice(0, MAX_MESSAGE_CONTENT)
      log.debug('message content truncated', message.role, content.length)
    }

    let toolResults = message.toolResults
    if (toolResults && toolResults.length > MAX_TOOL_RESULTS_PER_MSG) {
      toolResults = toolResults.slice(0, MAX_TOOL_RESULTS_PER_MSG)
    }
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
   * Trim `window` to at most `windowSize` turns. Any non-system turn that
   * scrolls off the front is folded into the conversation's structured digest so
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

  /**
   * Fold one evicted turn into the structured digest (anchored iterative
   * summarization): update the section state, re-render, trim to the token
   * budget (dropping oldest activity first), and persist best-effort.
   */
  private appendDigest(key: string, m: ChatMessage): void {
    if (m.role === 'system') return
    this.hydrate(key)
    const state = this.ensureState(key)
    updateDigestState(state, m)

    let rendered = renderDigest(state)
    // Token-budget the digest: shed the oldest activity lines first (they are
    // the least valuable — the artifact trail + intent + decisions stay).
    while (state.activity.length > 1 && tokenService.countText(rendered) > DIGEST_TOKEN_BUDGET) {
      state.activity.shift()
      rendered = renderDigest(state)
    }
    if (state.carryover && tokenService.countText(rendered) > DIGEST_TOKEN_BUDGET) {
      state.carryover = undefined
      rendered = renderDigest(state)
    }
    if (rendered.length > DIGEST_CHAR_LIMIT) rendered = rendered.slice(rendered.length - DIGEST_CHAR_LIMIT)

    this.digests.set(key, rendered)
    try {
      this.store?.saveSummary(key, rendered)
    } catch (err) {
      // The digest is the gist carried into the NEXT session. Failing to persist it
      // silently loses the conversation's memory across a restart, with the live
      // in-memory copy masking the problem for the rest of this session.
      report({
        code: 'memory.digest_persist_failed',
        source: 'memory',
        severity: 'warning',
        userMessage: 'The conversation summary could not be saved.',
        error: err,
        recoverable: false,
        notify: false
      })
    }
  }

  /** Lazily create the structured state, seeding a prior digest as carryover. */
  private ensureState(key: string): DigestState {
    let state = this.states.get(key)
    if (state) return state
    const prior = this.digests.get(key)?.trim()
    state = {
      ...(prior ? { carryover: prior } : {}),
      intent: '',
      files: [],
      tools: [],
      decisions: [],
      activity: [],
      nextSteps: []
    }
    this.states.set(key, state)
    return state
  }
}

/** Update the structured digest state from one evicted turn (no LLM). */
function updateDigestState(state: DigestState, m: ChatMessage): void {
  const content = (m.content ?? '').trim()
  if (m.role === 'user') {
    if (!state.intent && content) state.intent = truncate(content, 240)
    if (content) pushCapped(state.activity, `User: ${truncate(content, 200)}`, MAX_ACTIVITY)
  } else if (m.role === 'assistant') {
    if (content) {
      pushCapped(state.activity, `Assistant: ${truncate(content, 200)}`, MAX_ACTIVITY)
      for (const d of extractClauses(content, DECISION_RE)) addUnique(state.decisions, d, MAX_DECISIONS)
      for (const n of extractClauses(content, NEXT_STEP_RE)) addUnique(state.nextSteps, n, MAX_NEXT_STEPS)
    }
  }
  for (const use of m.toolUses ?? []) {
    if (use.name) addUnique(state.tools, use.name, MAX_TOOLS)
    for (const p of extractPaths(use.input)) addUnique(state.files, p, MAX_FILES)
  }
}

/** Render the structured digest to markdown, omitting empty sections. */
function renderDigest(state: DigestState): string {
  const parts: string[] = []
  if (state.carryover) parts.push(state.carryover)
  if (state.intent) parts.push(`**Session intent:** ${state.intent}`)
  if (state.files.length) parts.push(`**Files touched:** ${state.files.join(', ')}`)
  if (state.tools.length) parts.push(`**Tools used:** ${state.tools.join(', ')}`)
  if (state.decisions.length) parts.push(`**Decisions:**\n${bullets(state.decisions)}`)
  if (state.activity.length) parts.push(`**Recent activity:**\n${bullets(state.activity)}`)
  if (state.nextSteps.length) parts.push(`**Next steps:**\n${bullets(state.nextSteps)}`)
  return parts.join('\n')
}

/** Decision / next-step sentence cues (kept conservative to avoid noise). */
const DECISION_RE = /\b(decided|chose|choosing|will use|going with|opted for|switch(?:ed|ing)? to|instead of|the approach|use[sd]? .* because)\b/i
const NEXT_STEP_RE = /\b(next[,: ]|then i'?ll|to-?do|remaining|still need|next step|i'?ll now|plan to)\b/i

/** Pull up to two short clauses matching `re` from assistant text. */
function extractClauses(text: string, re: RegExp): string[] {
  const out: string[] = []
  const clauses = text.slice(0, 4_000).split(/(?<=[.!?\n])\s+/)
  for (const clause of clauses) {
    const c = clause.trim()
    if (c.length >= 8 && re.test(c)) {
      out.push(truncate(c, 160))
      if (out.length >= 2) break
    }
  }
  return out
}

/** Collect verbatim path-like values from a tool-use input. */
function extractPaths(input: Record<string, unknown> | undefined): string[] {
  if (!input) return []
  const out: string[] = []
  for (const key of PATH_ARG_KEYS) {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) out.push(v.trim())
    else if (Array.isArray(v)) {
      for (const item of v) if (typeof item === 'string' && item.trim()) out.push(item.trim())
    }
  }
  return out
}

function estimateMessageTokens(message: ChatMessage): number {
  let tokens = tokenService.countText(message.content)
  if (message.toolUses?.length) tokens += tokenService.countJson(message.toolUses)
  if (message.toolResults?.length) tokens += tokenService.countJson(message.toolResults)
  if (message.images?.length) {
    // Cap each image's contribution so one huge data-URL can't dominate.
    tokens += message.images.reduce((total, image) => total + Math.ceil(Math.min(image.length, 8_000) / 4), 0)
  }
  return Math.max(1, tokens)
}

/** Push to a bounded, most-recent-wins list (drops the oldest past `max`). */
function pushCapped(list: string[], value: string, max: number): void {
  list.push(value)
  if (list.length > max) list.splice(0, list.length - max)
}

/** Append if not already present, keeping at most `max` (oldest dropped). */
function addUnique(list: string[], value: string, max: number): void {
  if (list.includes(value)) return
  list.push(value)
  if (list.length > max) list.splice(0, list.length - max)
}

function bullets(items: string[]): string {
  return items.map((i) => `- ${i}`).join('\n')
}

function truncate(s: string, max: number): string {
  const clean = (s ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}
