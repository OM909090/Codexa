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
 */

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

  setTokenizer(fn: ((text: string) => number) | null): void {
    this.precise = fn
  }

  countText(text: string | null | undefined): number {
    if (!text) return 0
    if (this.precise) {
      try {
        return this.precise(text)
      } catch {
        // Precise tokenizer failed — fall through to the heuristic rather than
        // throwing inside a hot budgeting path.
      }
    }
    return this.estimate(text)
  }

  countJson(value: unknown): number {
    let serialized: string
    try {
      serialized = JSON.stringify(value) ?? ''
    } catch {
      // Circular or non-serializable — charge a small fixed cost rather than 0.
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
