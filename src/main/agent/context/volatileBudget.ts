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
  | 'dossier'
  | 'sharedproxy'
  | 'workspacetree'
  | 'plan'
  | 'notes'
  | 'digest'
  | 'memorybook'
  | 'knowledge'
  | 'profile'
  | 'experience'
  | 'recipe'
  | 'skill'
  /** Code Mode's compact MCP tool index (one line per tool). Admitted with
   *  `guaranteed: true` at the call site when Code Mode is on — it REPLACES
   *  the blanket MCP schemas, so dropping it would leave the run with
   *  neither the index nor the tools. Rendered from the registry, so it is
   *  bounded by {@link MCP_INDEX_MAX_CHARS}. */
  | 'mcpindex'

/**
 * Priority ranking (1 = kept first when the budget is tight). Rationale:
 *  1. identity   — who you serve / who you're talking to; wrong here = wrong task.
 *  2. plan       — the agent's live checklist for THIS task; tiny + the most
 *                  actionable working-memory item (what's done / what's left).
 *  3. notes      — the agent's OWN durable scratchpad (update_notes): the
 *                  decisions/state/gotchas it deliberately chose to keep. Ranked
 *                  above the digest because it is agent-authored and capped small
 *                  (~1k tokens), and it is the primary lever for surviving a
 *                  compaction — the notes the agent kept must outlive the auto
 *                  summary of the turns that got evicted.
 *  4. digest     — this session's continuity (compressed early turns; irreplaceable).
 *  5. memorybook — the memory-book INDEX (§5.4): cheap, navigational, and
 *                  what grounds the FIRST response. Outranks the slices below.
 *  6. knowledge  — durable cross-session facts the digest doesn't capture.
 *  7. profile    — the owner's long-term "how you work" (frequent commands +
 *                  coding style); small, durable, and directly task-shaping.
 *  8. experience — procedural recall (past successes to imitate / failures to avoid).
 *  9. recipe     — the owner's own saved procedures (names/descriptions) it can
 *                  re-run; self-authored + task-specific, so above generic skills.
 *  10. skill     — installed playbooks (useful, but static workspace guidance).
 */
const PRIORITY: Record<VolatileBlockKind, number> = {
  identity: 1,
  // Dossier is the external-surface contact profile — same rank as identity
  // (who you are talking to). Kept adjacent so budget trims never prefer a
  // global store over a third-party chat's notes here.
  dossier: 2,
  // The owner-published shared projection — the small slice of the owner's
  // life the proxy may read. Ranked just below the contact dossier so a tight
  // budget still keeps the contact's own facts over the owner's projection.
  sharedproxy: 3,
  // Live File Explorer snapshot of the workspace's active working directory —
  // pre-loaded from Turn 1 so the agent knows its files without probing list_dir.
  workspacetree: 4,
  plan: 5,
  notes: 6,
  digest: 7,
  // The memory-book INDEX (§5.4): the navigational table of contents the agent
  // consults before checking out detail. Ranked above the knowledge slice —
  // the index is what makes the first response grounded even when the full
  // recall blocks lose the budget race.
  memorybook: 8,
  knowledge: 9,
  profile: 10,
  experience: 11,
  recipe: 12,
  skill: 13,
  // Code Mode index — lowest priority, but admitted with `guaranteed: true`
  // when Code Mode is on (see the kind comment), so the priority only orders
  // it against the other blocks, never drops it.
  mcpindex: 14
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
  /**
   * When true, this block is guaranteed admission for this turn even when the
   * volatile budget is tight (e.g. a user-invoked `/skill` or `/category` deck).
   */
  guaranteed?: boolean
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
 * dilutes attention (context-degradation: distraction).
 *
 * Raised 8k → 12k for Strategy-1 lossless-enough carryover: the digest alone
 * can now legitimately be 4-6k on a large window (120 files + 60 near-verbatim
 * activity lines), and an 8k combined ceiling forced the budget race to drop
 * skills/experience whole on exactly the long sessions that need them. 12k is
 * still <10% of a 128k window, so the history share is preserved.
 */
export const VOLATILE_CONTEXT_BUDGET_CEILING = 12_000

/** Headroom (tokens) reserved ABOVE the sum of the configured per-block budgets
 *  (digest + knowledge + experience) for the blocks that have NO per-block cap —
 *  identity and skills. The caller folds this into
 *  `minCeiling` so the shared cap never clips what the user configured. */
export const VOLATILE_UNBUDGETED_HEADROOM = 4_000

/**
 * Target ceiling (tokens) for the FIXED prompt-side overhead re-sent on EVERY
 * turn: the system prompt + the tool schemas + the volatile memory blocks.
 *
 * WHY THIS EXISTS: that overhead used to be a set of independent constants with
 * no relationship to the model actually selected. Measured on a 200K-window
 * model in the `code` workspace it came to ~11.2k tokens on the lean path and
 * ~19.2k once the memory blocks filled — and NONE of it scaled down. On a small
 * local window (llama.cpp and Ollama both default to 4K–8K, which
 * `LOCAL_CONTEXT_WINDOW` correctly detects) the system prompt plus the core tool
 * schemas alone came to ~11k tokens, i.e. LARGER THAN THE ENTIRE WINDOW, so the
 * request could not be built at all no matter how much history was trimmed.
 *
 * 10k is the deliberate ceiling for a comfortable window: enough for the full
 * behavioral doctrine plus the lean tool catalog, and small enough that a 128K
 * model still has ~92% of its window for actual work.
 */
export const INITIAL_CONTEXT_TARGET = 10_000

/**
 * Fraction of a SMALL model window the fixed overhead may occupy. Deliberately
 * conservative: at 0.35 an 8,192-token model spends ~2.8k on prompt+tools and
 * keeps ~5.3k for history and the reply, which is workable. Above ~0.5 the
 * request fits but the model has no room left to be useful.
 */
const INITIAL_CONTEXT_RATIO = 0.35

/** Floor so even a pathologically small window still gets a usable prompt. */
const INITIAL_CONTEXT_FLOOR = 2_000

/**
 * The token budget for the fixed prompt-side overhead, DERIVED FROM THE MODEL'S
 * WINDOW. Scales down on small windows and caps at
 * {@link INITIAL_CONTEXT_TARGET} on large ones — a 1M-window model does not need
 * (and should not pay for) a proportionally enormous fixed prefix, because that
 * prefix is re-sent on every single ReAct step.
 *
 * Exported pure so the assembler, the renderer's meter, and the tests all
 * compute the identical number.
 */
export function initialContextBudgetFor(contextWindow: number): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200_000
  return Math.max(INITIAL_CONTEXT_FLOOR, Math.min(INITIAL_CONTEXT_TARGET, Math.floor(win * INITIAL_CONTEXT_RATIO)))
}

/**
 * Model-window threshold below which the system prompt switches to its COMPACT
 * tier and the tool catalog is forced to the core set.
 *
 * Set at 32K because that is the first window size at which
 * {@link initialContextBudgetFor} stops binding (32_000 × 0.35 = 11.2k, above the
 * 10k target), i.e. exactly the point where the full prompt + lean tools fit
 * without crowding out history. Below it, the optional guidance layers
 * (device control, agent relay, self-wake) are replaced by one-line
 * pointers — the capabilities still exist and are still reachable via
 * `load_tools`, they are simply not documented up front.
 */
export const PROMPT_COMPACT_WINDOW_THRESHOLD = 32_000

/**
 * Whether a given model window requires the compact prompt tier. Pure, so the
 * prompt composer, the assembler and the tests agree.
 */
export function needsCompactPrompt(contextWindow: number): boolean {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200_000
  return win < PROMPT_COMPACT_WINDOW_THRESHOLD
}

/**
 * Window below which even the CORE tool set is too expensive and the catalog is
 * cut to {@link MINIMAL_TOOL_NAMES} — files, shell, search, and `load_tools`.
 *
 * The core set is ~3.4k tokens of schema. On a 12K window that is affordable
 * alongside the compact prompt; on an 8K window it leaves too little for history,
 * and on a 4K window (llama.cpp's own default, reachable via an explicit window
 * override) the request does not fit at all. The minimal set is ~1.6k, which
 * brings 8K down to comfortable and makes 4K possible.
 *
 * Nothing becomes unreachable: `load_tools` is always included, so every gated
 * group is still one call away.
 */
export const MINIMAL_TOOL_WINDOW_THRESHOLD = 12_000

/** Whether a window is small enough to require the minimal tool catalog. */
export function needsMinimalTools(contextWindow: number): boolean {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200_000
  return win < MINIMAL_TOOL_WINDOW_THRESHOLD
}

/**
 * Token allowance for the VOLATILE memory blocks, enforced against the
 * window-derived {@link initialContextBudgetFor} and the MEASURED cost of the
 * system prompt.
 *
 * This is what makes the initial-context budget real rather than advisory. The
 * ordinary {@link volatileBudgetFor} answer is capped so that
 * `systemPrompt + memory` stays inside the budget — on a 200K window that pulls
 * memory from a flat 8k down to whatever the budget leaves after the ~5.3k
 * prompt, and on a small window it collapses to the floor so the doctrine and the
 * tool schemas are never squeezed out by recall.
 *
 * Tool schemas are deliberately NOT subtracted here: they are governed by the
 * tool tier ({@link needsMinimalTools}) because only the Orchestrator knows which
 * groups are active, and double-counting them would starve memory on every turn.
 */
export function volatileAllowanceFor(contextWindow: number, promptTokens: number, minCeiling = 0): number {
  const base = volatileBudgetFor(contextWindow, minCeiling)
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200_000
  // On standard/large windows (>= 32K), the full stable system prompt (~9-11k tok)
  // already exceeds INITIAL_CONTEXT_TARGET (10k); subtracting prompt from 10k used
  // to clamp EVERY 128K/200K/1M model down to the 2,000-token floor and silently
  // starve knowledge/profile/experience/skills/workspacetree. Only enforce the tight
  // combined initial-context cap on compact (< 32K) windows.
  if (win >= PROMPT_COMPACT_WINDOW_THRESHOLD) {
    return base
  }
  const budget = initialContextBudgetFor(win)
  const prompt = Number.isFinite(promptTokens) && promptTokens > 0 ? Math.floor(promptTokens) : 0
  const remaining = budget - prompt
  return Math.min(base, Math.max(VOLATILE_CONTEXT_BUDGET_FLOOR, remaining))
}

/**
 * Adaptive token/depth/entry budget for the Turn-1 workspace File Explorer tree.
 * Keeps tiny windows and Collaborative Mode thin orchestrators lean while giving
 * standard and large windows a complete, grounded view of the working directory.
 */
export function workspaceTreeBudgetFor(
  contextWindow: number,
  compact: boolean,
  collabMode = false
): { maxTokens: number; maxDepth: number; maxEntries: number } {
  if (collabMode) return { maxTokens: 300, maxDepth: 2, maxEntries: 60 }
  if (compact) return { maxTokens: 350, maxDepth: 2, maxEntries: 60 }
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200_000
  if (win >= 200_000) return { maxTokens: 2_400, maxDepth: 8, maxEntries: 750 }
  const maxTokens = Math.min(1_800, Math.max(600, Math.floor(win * 0.01)))
  return { maxTokens, maxDepth: 6, maxEntries: 450 }
}

/** Baseline digest budget (tokens) — the floor for {@link digestBudgetFor}, and
 *  the size used on small windows. Raised 1.2k → 2k: the digest is the ONLY
 *  record of everything older than the verbatim tail after an 85%→10%
 *  compaction, and 1.2k forced the render loop to shed activity lines that the
 *  model then hallucinated back. */
export const DIGEST_BUDGET_BASELINE = 2_000

/** Ceiling (tokens) for the auto-scaled digest, so a huge window can't turn the
 *  pinned summary into a per-turn cost centre of its own. Raised 16k → 32k so a
 *  1M-window session can carry a genuinely lossless-enough manifest. */
export const DIGEST_BUDGET_CEILING = 32_000

/** Share of the model window given to the rolling digest when auto-scaling.
 *  Raised 1% → 1.5%: ~3k on a 200k window, ~15k on 1M — still a small fraction
 *  of context for the artifact that prevents post-compaction hallucination. */
const DIGEST_BUDGET_RATIO = 0.015

/**
 * Resolve the token budget for the rolling session DIGEST — the compressed
 * "what happened earlier" summary pinned into every turn, and the part of the
 * post-compaction carryover that carries continuity.
 *
 * `configured > 0` (settings.limits.memoryDigestTokenBudget) always wins.
 * Otherwise the budget AUTO-SCALES at {@link DIGEST_BUDGET_RATIO} of the model
 * window, clamped to [{@link DIGEST_BUDGET_BASELINE}, {@link DIGEST_BUDGET_CEILING}].
 *
 * WHY scale: compaction now keeps a ~10% carryover, so on a 1M-window model
 * there is ~100k of room for continuity — yet the digest was hard-capped at the
 * 1.2k baseline, making the summary (the ONLY record of everything older than
 * the carryover) the weakest link right after a compaction. 1% of the window
 * (10k at 1M) buys a far richer artifact trail for ~1% of context. Small windows
 * keep the baseline, so nothing changes for them.
 *
 * MUST be the single resolver for this number: it sizes both the digest RENDER
 * (MemoryService) and the volatile-block CEILING (via the Orchestrator's budget
 * sum). If those two disagree, a digest rendered larger than the shared volatile
 * budget is admitted nowhere and silently vanishes from the prompt.
 */
export function digestBudgetFor(contextWindow: number, configured = 0): number {
  if (Number.isFinite(configured) && configured > 0) return Math.floor(configured)
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 200_000
  const scaled = Math.floor(win * DIGEST_BUDGET_RATIO)
  return Math.min(DIGEST_BUDGET_CEILING, Math.max(DIGEST_BUDGET_BASELINE, scaled))
}

/** Marker left where {@link fitTextToTokens} cut the middle of a text. */
export const TRUNCATION_MARKER = '\n…[summary truncated to fit the context budget]…\n'

/**
 * Fit `text` into `maxTokens` by keeping its HEAD and TAIL — a session summary
 * opens with the intent and ends with the recent activity / next steps, so the two
 * ends matter most and the middle is what goes. Returns the text unchanged when it
 * already fits, '' when not even a fragment fits. Pure; used wherever a summary
 * must be BOUNDED instead of dropped whole (the digest's prompt slot, the digest
 * fold's carryover, the session handoff).
 */
export function fitTextToTokens(text: string, maxTokens: number, tokens: ITokenService): string {
  const limit = Math.max(0, Math.floor(maxTokens))
  if (!text || tokens.countText(text) <= limit) return text
  if (limit <= 0) return ''
  const total = tokens.countText(text)
  let chars = Math.floor(text.length * (limit / Math.max(1, total)) * 0.95)
  for (let i = 0; i < 12 && chars > 0; i++) {
    const head = Math.floor(chars * 0.4)
    const tail = chars - head
    const out = `${text.slice(0, head)}${TRUNCATION_MARKER}${text.slice(text.length - tail)}`
    if (tokens.countText(out) <= limit) return out
    chars = Math.floor(chars * 0.85)
  }
  return ''
}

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
    // GUARANTEED block: the identity block carries the owner profile AND the
    // durable `remember` notes — the user's explicit standing instructions. It
    // must ALWAYS be in context (the whole point of "remember"), so it is never
    // dropped for budget, exactly like the system prompt itself. It is bounded
    // (owner + a token-capped memory slice), so force-including it cannot bloat
    // the prompt. It is priority-1, so it is also processed first and lower
    // blocks simply budget against the remainder.
    if (GUARANTEED_BLOCKS.has(block.kind) || block.guaranteed) {
      admitted.add(block.kind)
      spent += cost
      continue
    }
    if (spent + cost > maxTokens) continue // drop this (lower-priority) block whole
    admitted.add(block.kind)
    spent += cost
  }
  return admitted
}

/**
 * Blocks that are ALWAYS admitted regardless of the budget — the durable memory
 * the user explicitly asked to keep. Bounded at the source, so guaranteeing them
 * cannot bloat the prompt; dropping them silently is exactly the "I told it to
 * remember but it never remembers" bug.
 */
const GUARANTEED_BLOCKS: ReadonlySet<VolatileBlockKind> = new Set<VolatileBlockKind>(['identity'])
