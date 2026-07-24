import type { ITokenService } from '../../provider/TokenService'

/**
 * Shared token budget for the volatile memory-context blocks.
 *
 * WHY: the five memory blocks (identity, knowledge, experience, skills, digest)
 * each used to self-append to the system prompt with NO
 * shared cap. Individually bounded, collectively unbounded — on a rich session
 * they could crowd out live history and dilute attention (context-degradation:
 * distraction; context-fundamentals: signal density over volume). This module
 * imposes ONE explicit budget over all of them, admitting whole blocks in a
 * fixed priority order until the budget is spent, so the prompt cannot bloat.
 *
 * All token counts go through {@link ITokenService.countText} (never chars/4).
 */

/** The volatile block kinds, in priority order (highest kept first). */
export type VolatileBlockKind =
  | 'identity'
  | 'plan'
  | 'digest'
  | 'knowledge'
  | 'profile'
  | 'experience'
  | 'recipe'
  | 'skill'

/**
 * Priority ranking (1 = kept first when the budget is tight). Rationale:
 *  1. identity   — who you serve / who you're talking to; wrong here = wrong task.
 *  2. plan       — the agent's live checklist for THIS task; tiny + the most
 *                  actionable working-memory item (what's done / what's left).
 *  3. digest     — this session's continuity (compressed early turns; irreplaceable).
 *  4. knowledge  — durable cross-session facts the digest doesn't capture.
 *  5. profile    — the owner's long-term "how you work" (frequent commands +
 *                  coding style); small, durable, and directly task-shaping.
 *  6. experience — procedural recall (past successes to imitate / failures to avoid).
 *  7. recipe     — the owner's own saved procedures (names/descriptions) it can
 *                  re-run; self-authored + task-specific, so above generic skills.
 *  8. skill      — installed playbooks (useful, but static workspace guidance).
 */
const PRIORITY: Record<VolatileBlockKind, number> = {
  identity: 1,
  plan: 2,
  digest: 3,
  knowledge: 4,
  profile: 5,
  experience: 6,
  recipe: 7,
  skill: 8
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

/**
 * Absolute ceiling (tokens) on the combined volatile blocks, regardless of the
 * model's window size. WHY: with only the 25% ratio, a large window (e.g. 200k)
 * reserves ~50k tokens for memory — so the cross-session blocks (identity +
 * knowledge slice + digest + experience + skills) could pack tens of
 * thousands of tokens into EVERY turn, even a "hi". That burns tokens and
 * dilutes attention (context-degradation: distraction). 8k is generous for these
 * blocks in normal use while capping the pathological, window-scaled bloat.
 */
export const VOLATILE_CONTEXT_BUDGET_CEILING = 8_000

/** Headroom (tokens) reserved ABOVE the sum of the configured per-block budgets
 *  (digest + knowledge + experience) for the blocks that have NO per-block cap —
 *  identity and skills. The caller folds this into
 *  `minCeiling` so the shared cap never clips what the user configured. */
export const VOLATILE_UNBUDGETED_HEADROOM = 4_000

/**
 * Resolve the volatile budget (tokens) for a given model context window: the
 * 25% share, clamped to [FLOOR, ceiling]. The ceiling is the MAX of the baseline
 * {@link VOLATILE_CONTEXT_BUDGET_CEILING} and `minCeiling` — so when the caller
 * derives `minCeiling` from the CONFIGURED per-block budgets, raising those
 * budgets raises this aggregate cap too and it never clips configured recall.
 * The 25% ratio still binds on small windows (protecting live history), so a
 * large configured budget can't starve the conversation on a tiny model.
 */
export function volatileBudgetFor(contextWindow: number, minCeiling = 0): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200_000
  const ratioBudget = Math.floor(win * VOLATILE_CONTEXT_BUDGET_RATIO)
  const floorForCeiling = Number.isFinite(minCeiling) && minCeiling > 0 ? minCeiling : 0
  const ceiling = Math.max(VOLATILE_CONTEXT_BUDGET_CEILING, floorForCeiling)
  return Math.min(ceiling, Math.max(VOLATILE_CONTEXT_BUDGET_FLOOR, ratioBudget))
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
