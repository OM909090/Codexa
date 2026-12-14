/**
 * TokenService — the single authority for token estimation across the agent
 * runtime.
 *
 * WHY THIS EXISTS
 * Token accounting used to be a flat `Math.ceil(chars / 4)` scattered across
 * the Orchestrator, ProviderService, and MemoryService. That heuristic is wrong
 * for code (≈3.3 chars/token), URLs/paths (every slash/dot is a token), and
 * CJK text (≈1 char/token), and having three copies meant three places to drift
 * (see context-fundamentals, Gotcha: "character-based token estimates silently
 * drift"). This module centralizes estimation behind one interface so:
 *   1. every budget decision uses the same numbers, and
 *   2. a precise tokenizer (tiktoken / a provider count endpoint) can be dropped
 *      in later via `setTokenizer` WITHOUT touching any call site.
 *
 * It is deliberately dependency-free (no native tokenizer required) so it works
 * offline in the packaged app; the heuristic is content-aware rather than flat.
 *
 * The per-turn / per-tool token ESTIMATORS ({@link estimateMessageTokens},
 * {@link estimateToolTokens}) also live here — they are the only consumers that
 * matter and they defer every count to the shared {@link tokenService}, so all
 * budgeting is content-aware and identical everywhere (no scattered chars/4).
 */
import type { ChatMessage } from '@shared/types'
import type { ProviderStreamEvent } from '../contracts'
import { createLogger } from '@shared/logger'

/** Estimation seam. Implementations must be synchronous and cheap. */
export interface ITokenService {
  /** Estimated tokens for a text blob. Empty/nullish → 0. */
  countText(text: string | null | undefined): number
  /** Estimated tokens for a value serialized as JSON (tool schemas, tool input). */
  countJson(value: unknown): number
  /**
   * Install a precise tokenizer (e.g. tiktoken) to override the heuristic.
   * Pass null to fall back to the built-in content-aware estimate.
   */
  setTokenizer(fn: ((text: string) => number) | null): void
}

const log = createLogger('provider:tokens')

/** Approx characters-per-token by content class (English-centric models). */
const CHARS_PER_TOKEN_PROSE = 4.0
const CHARS_PER_TOKEN_CODE = 3.1
/** Above this ratio of punctuation/symbol characters, treat text as code-like. */
const CODE_PUNCTUATION_RATIO = 0.15
/** CJK / full-width ranges where each character is ~1 token. */
const CJK_RE =
  /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/g

/**
 * Content-aware token estimator with a pluggable precise-tokenizer override.
 * Not exact, but materially closer than flat chars/4 and consistent everywhere.
 */
export class TokenService implements ITokenService {
  private precise: ((text: string) => number) | null = null
  /** Whether the precise-tokenizer failure has already been reported. */
  private preciseFailureReported = false

  setTokenizer(fn: ((text: string) => number) | null): void {
    this.precise = fn
    this.preciseFailureReported = false
  }

  /**
   * Report the FIRST failure of an installed precise tokenizer. `countText` is a
   * hot path called many times per turn, so this must fire once — but it must
   * fire: after it, every token count in the app silently becomes an estimate,
   * which changes how much history and how many tool schemas fit in the context
   * window. A silent downgrade here looks like unexplained context loss later.
   */
  private notePreciseFailure(err: unknown): void {
    if (this.preciseFailureReported) return
    this.preciseFailureReported = true
    log.warn('precise tokenizer failed — falling back to the heuristic estimate for this session:', err)
  }

  countText(text: string | null | undefined): number {
    if (!text) return 0
    if (this.precise) {
      try {
        return this.precise(text)
      } catch (err) {
        // Precise tokenizer failed — fall through to the heuristic rather than
        // throwing inside a hot budgeting path. Reported ONCE: after this, every
        // token count in the app is an estimate, which silently changes how much
        // context fits, so the switch must not be invisible.
        this.notePreciseFailure(err)
      }
    }
    return this.estimate(text)
  }

  countJson(value: unknown): number {
    let serialized: string
    try {
      serialized = JSON.stringify(value) ?? ''
    } catch (err) {
      // Circular or non-serializable — charge a small fixed cost rather than 0.
      // Absorbed on purpose: a budgeting path must never throw, and the fixed
      // cost keeps the estimate conservative.
      void err
      return 50
    }
    return this.countText(serialized)
  }

  /** The built-in heuristic: split CJK (≈1 token/char) from the rest, and pick a
   *  chars-per-token ratio for the rest by punctuation density. */
  private estimate(text: string): number {
    const cjkMatches = text.match(CJK_RE)
    const cjkCount = cjkMatches ? cjkMatches.length : 0
    const rest = cjkCount > 0 ? text.replace(CJK_RE, '') : text
    if (rest.length === 0) return cjkCount

    let punctuation = 0
    for (let i = 0; i < rest.length; i++) {
      const c = rest.charCodeAt(i)
      const isAlnum =
        (c >= 48 && c <= 57) || // 0-9
        (c >= 65 && c <= 90) || // A-Z
        (c >= 97 && c <= 122) // a-z
      const isSpace = c === 32 || c === 9 || c === 10 || c === 13
      if (!isAlnum && !isSpace) punctuation++
    }
    const ratio =
      punctuation / rest.length > CODE_PUNCTUATION_RATIO
        ? CHARS_PER_TOKEN_CODE
        : CHARS_PER_TOKEN_PROSE

    return cjkCount + Math.ceil(rest.length / ratio)
  }
}

/** Shared default instance. Consumers may inject their own for testing. */
export const tokenService: ITokenService = new TokenService()

/** Count only observable output when usage is absent. Group deltas so a
 * provider that sends one character per frame isn't charged one token each. */
export class StreamOutputEstimate {
  private pending = ''
  private counted = 0

  add(event: ProviderStreamEvent): void {
    if (event.type === 'text' || event.type === 'reasoning') this.pending += event.text ?? ''
    if (event.type === 'tool_use') this.pending += event.toolName ?? ''
    if (event.type === 'tool_use' || event.type === 'tool_input') this.pending += event.inputJson ?? ''
    if (this.pending.length >= 4096) {
      this.counted += tokenService.countText(this.pending)
      this.pending = ''
    }
  }

  total(): number {
    return this.counted + tokenService.countText(this.pending)
  }
}

// ── Per-turn / per-tool token estimators (merged from the former tokens.ts) ──
// Both defer every count to the shared tokenService above, so budgeting is
// content-aware and identical to every other consumer (no scattered chars/4).

/**
 * Flat per-image token charge. Vision blocks aren't text, so the tokenizer
 * can't size them; providers bill a roughly fixed cost per image, so we reserve
 * a conservative block cost to keep image-heavy turns inside the window.
 */
const IMAGE_TOKEN_COST = 1_400

/**
 * Estimate the tokens one conversation turn consumes: its text content, any
 * tool-call inputs (as JSON) and names, any tool-result text, any REPLAYED
 * REASONING, plus a flat block cost per attached image (message images + images
 * riding inside tool results).
 *
 * `m.reasoning` is counted because it is genuinely re-sent: `openai.ts` puts
 * `reasoning_content` on every assistant tool-use turn when the endpoint needs
 * thinking replay (an extended-thinking model behind an OpenAI→Anthropic proxy
 * rejects a follow-up tool turn whose thinking block is missing). Not counting
 * it made the fitter blind to 1–8K hidden tokens per turn — so compaction and
 * the memory budgets, which both read this, under-reserved and the request
 * overflowed the window at exactly the point where a long reasoning run could
 * least afford it.
 */
export function estimateMessageTokens(m: ChatMessage): number {
  let tokens = tokenService.countText(m.content)
  if (m.reasoning) tokens += tokenService.countText(m.reasoning)
  if (m.toolUses) {
    for (const t of m.toolUses) tokens += tokenService.countJson(t.input) + tokenService.countText(t.name)
  }
  if (m.toolResults) {
    for (const r of m.toolResults) tokens += tokenService.countText(r.content)
  }
  const imageCount =
    (m.images?.length ?? 0) + (m.toolResults?.reduce((n, r) => n + (r.images?.length ?? 0), 0) ?? 0)
  return tokens + imageCount * IMAGE_TOKEN_COST
}

/**
 * Estimate the tokens the tool JSON schemas add to the request. A large tool
 * set (built-ins + MCP) can consume thousands of tokens after serialization, so
 * this reservation keeps them from silently pushing a request over the window.
 */
export function estimateToolTokens(tools: unknown[]): number {
  if (!tools || tools.length === 0) return 0
  let tokens = 0
  for (const t of tools) tokens += tokenService.countJson(t)
  return tokens
}
