import type { ITokenService } from '../../provider/TokenService'

/**
 * Shared token budget for the volatile memory-context blocks.
 *
 * WHY: the six memory blocks (identity, knowledge, experience, skills, digest,
 * semantic retrieval) each used to self-append to the system prompt with NO
 * shared cap. Individually bounded, collectively unbounded — on a rich session
 * they could crowd out live history and dilute attention (context-degradation:
 * distraction; context-fundamentals: signal density over volume). This module
 * imposes ONE explicit budget over all of them, admitting whole blocks in a
 * fixed priority order until the budget is spent, so the prompt cannot bloat.
 *
 * All token counts go through {@link ITokenService.countText} (never chars/4).
 */

/** The six volatile block kinds, in priority order (highest kept first). */
export type VolatileBlockKind =
  | 'identity'
  | 'digest'
  | 'knowledge'
  | 'experience'
  | 'skill'
  | 'retrieval'

/**
 * Priority ranking (1 = kept first when the budget is tight). Rationale:
 *  1. identity   — who you serve / who you're talking to; wrong here = wrong task.
 *  2. digest     — this session's continuity (compressed early turns; irreplaceable).
 *  3. knowledge  — durable cross-session facts the digest doesn't capture.
 *  4. experience — procedural recall (past successes to imitate / failures to avoid).
 *  5. skill      — installed playbooks (useful, but static workspace guidance).
 *  6. retrieval  — semantic best-effort memories (lowest signal-per-token; already gated).
 */
const PRIORITY: Record<VolatileBlockKind, number> = {
  identity: 1,
  digest: 2,
  knowledge: 3,
  experience: 4,
  skill: 5,
  retrieval: 6
}

/** A candidate volatile block plus the rendered text used for token accounting. */
export interface VolatileBlock {
  kind: VolatileBlockKind
  /** The raw block text as gathered from its service ('' when empty). */
  text: string
  /**
   * The text whose tokens count against the budget — the *rendered* form when a
   * block is wrapped before it enters the prompt (e.g. the digest heading), else
   * the same as {@link text}. Defaults to `text`.
   */
  rendered?: string
}

/**
 * Fraction of the model context window reserved for the combined volatile
 * memory blocks. Generous enough that in normal operation every self-limited
 * block fits (no behavior change), tight enough to cap pathological bloat and
 * to scale down on small model windows.
 */
export const VOLATILE_CONTEXT_BUDGET_RATIO = 0.25

/** Floor so a tiny model window still admits the top-priority blocks. */
const VOLATILE_CONTEXT_BUDGET_FLOOR = 2_000

/** Resolve the volatile budget (tokens) for a given model context window. */
export function volatileBudgetFor(contextWindow: number): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 128_000
  return Math.max(VOLATILE_CONTEXT_BUDGET_FLOOR, Math.floor(win * VOLATILE_CONTEXT_BUDGET_RATIO))
}

/**
 * Admit volatile blocks in priority order until `maxTokens` is spent. Whole
 * blocks only — a partially-truncated identity/knowledge block risks severing
 * an identifier mid-token (context-compression: code/identifiers don't survive
 * partial cuts), so a block that doesn't fit is dropped, not sliced. Empty
 * blocks are ignored (they cost nothing and admit trivially).
 *
 * Returns the set of admitted kinds; the caller renders only those.
 */
export function budgetVolatileBlocks(
  blocks: VolatileBlock[],
  maxTokens: number,
  tokens: ITokenService
): Set<VolatileBlockKind> {
  const admitted = new Set<VolatileBlockKind>()
  const ordered = [...blocks].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind])
  let spent = 0
  for (const block of ordered) {
    const text = block.rendered ?? block.text
    if (!text.trim()) continue
    const cost = tokens.countText(text)
    if (spent + cost > maxTokens) continue // drop this (lower-priority) block whole
    admitted.add(block.kind)
    spent += cost
  }
  return admitted
}
