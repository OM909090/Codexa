import type { ChatMessage, WorkspaceId } from '@shared/types'
import type {
  IEmbeddingService,
  IEpisodeService,
  IIdentityService,
  IKnowledgeService,
  IMemoryService,
  IProviderService,
  IWorkingMemoryService
} from '../../contracts'
import { tokenService, type ITokenService } from '../../provider/TokenService'
import { composeSystemPrompt, DIGEST_HEADING } from './systemPrompt'
import { budgetVolatileBlocks, volatileBudgetFor, VOLATILE_UNBUDGETED_HEADROOM, type VolatileBlock } from './volatileBudget'
import { isTrivialTurn } from './triviality'

/**
 * ContextAssembler — the "context engine" seam that turns a turn's inputs into
 * the system messages sent to the model. It owns three concerns the ReAct loop
 * should not:
 *   1. system-prompt assembly (via the pure `composeSystemPrompt`);
 *   2. gathering + budgeting the volatile memory blocks (identity, knowledge,
 *      experience, skills, digest) under ONE shared cap; and
 *   3. the per-turn compaction seam (fit live history to a token budget, and
 *      decide whether a single-session channel should roll to a fresh session).
 *
 * It emits nothing and logs nothing — it returns an {@link AssembledContext} and
 * lets the Orchestrator own the event bus + logger (so notices/logs keep their
 * existing shape and scope). All token estimates go through `tokenService`.
 */

/** Default context window when the provider exposes no `contextWindowFor`. */
const DEFAULT_CONTEXT_WINDOW = 200_000

/** Per-turn history budget as a fraction of the window on TYPED turns. */
const TYPED_HISTORY_RATIO = 0.5

/**
 * Tighter fraction on VOICE / island turns so the per-turn context is smaller →
 * lower time-to-first-token. Only the compaction BUDGET changes; the streamed
 * reply / generate-ahead TTS path is untouched.
 */
const VOICE_HISTORY_RATIO = 0.25

/**
 * Feature flag for the tighter voice trim. When false, voice turns fall back to
 * {@link TYPED_HISTORY_RATIO} (identical to pre-trim behavior); typed turns are
 * unaffected either way.
 */
const VOICE_CONTEXT_TRIM_ENABLED = true

/** Floor for the fitted per-turn history budget (never starve a tiny window). */
const HISTORY_BUDGET_FLOOR = 2_000

/**
 * Absolute ceiling (tokens) on the per-turn VERBATIM history budget, regardless
 * of the model window. WHY: `window * ratio` on a large window (e.g. a 1M-token
 * model) reserves HUNDREDS OF THOUSANDS of tokens of verbatim history that are
 * re-sent on EVERY ReAct step — the single dominant token drain on long,
 * tool-heavy tasks. Older turns fold into the rolling DIGEST (an anchored
 * summary), so capping the verbatim window COMPRESSES context, it does not lose
 * it, and durable facts stay pullable from the knowledge graph. Mirrors the
 * volatile-block ceiling. Overridable via `getHistoryBudgetCap`
 * (settings.limits.historyTokenBudget); 0/absent ⇒ this default.
 */
export const MAX_HISTORY_BUDGET = 64_000

/** Tighter ceiling for voice/island turns — low latency and short spoken threads
 *  need far less verbatim history than a typed coding session. */
export const MAX_HISTORY_BUDGET_VOICE = 16_000

/**
 * Hard fraction of the window above which a SINGLE-SESSION channel (voice/island
 * + the one continuing Telegram session) — whose fitted context, AFTER the
 * per-turn compaction, STILL exceeds this line — is prompted to roll into a
 * fresh session. Always derived from `provider.contextWindowFor()`, never a
 * hardcoded token count.
 */
const COMPACT_NEW_SESSION_HARD_RATIO = 0.9

/** Everything the Orchestrator needs from a turn's context assembly. */
export interface AssembledContext {
  /** System messages to prepend: stable prefix + volatile suffix. */
  systemMessages: ChatMessage[]
  /** Model context window used (registry value or the default fallback). */
  contextWindow: number
  /** History-budget fraction applied this turn (typed 0.5 / voice 0.25). */
  historyRatio: number
  /** Fitted per-turn history budget in tokens. */
  historyBudget: number
  /** Whether the voice trim flag was on (log-only instrumentation). */
  trimEnabled: boolean
  /** Result of the per-turn compaction seam (undefined when memory lacks it). */
  compaction?: { compactedMessages: number; estimatedTokens: number }
  /** True when a single-session channel is still over the hard threshold post-compaction. */
  shouldPromptNewSession: boolean
  /** Local token estimate of the fixed prompt-side context this turn — surfaced
   *  in the renderer's context-meter hover so the owner sees where tokens go. */
  breakdown: { systemPrompt: number; memory: number; skills: number }
}

/** Per-turn inputs the assembler needs (a projection of the run's RunOptions). */
export interface ContextAssemblyInput {
  workspace: WorkspaceId
  /** Memory/conversation scope (already resolved from RunOptions.memoryKey). */
  memKey: string
  prompt: string
  voice: boolean
  island: boolean
  /** voice || island — drives the tighter history budget + single-session gating. */
  voiceTurn: boolean
  signal: AbortSignal
}

/** Optional service dependencies (all no-op when absent, exactly as today). */
export interface ContextAssemblerDeps {
  memory?: IMemoryService
  /** Tier-1 working memory: supplies the agent's current-plan block. */
  workingMemory?: IWorkingMemoryService
  identity?: IIdentityService
  knowledge?: IKnowledgeService
  episodes?: IEpisodeService
  /** Optional LOCAL semantic-recall service. When enabled + a model is loaded,
   *  the assembler embeds the query once and passes the vector to the retrieval
   *  blocks for a hybrid (lexical + semantic) ranking. Absent ⇒ pure lexical. */
  embeddings?: IEmbeddingService
  getCwd?: () => string
  /**
   * Tier-0 skill disclosure: the category census plus any skill matching THIS
   * turn's prompt. Takes the prompt so matching is relevance-based — the previous
   * signature received only the workspace, which is why it could do nothing but
   * concatenate skills in install order.
   */
  getSkillContext?: (workspace: WorkspaceId, prompt: string) => string
  /** Tier-4 procedural memory: supplies the "saved procedures you can run"
   *  discovery block (owner workspaces only). */
  getRecipeContext?: (workspace: WorkspaceId) => string
  /** Tier-2 long-term memory: supplies the "how you work" profile block
   *  (frequent commands + coding style; owner workspaces only). */
  getProfileContext?: (workspace: WorkspaceId) => string
  /**
   * Sum of the CONFIGURED per-block memory budgets (digest + knowledge +
   * experience). Used to raise the shared volatile ceiling so it never clips
   * what the owner explicitly configured (throughput safety). Optional — when
   * absent the ceiling falls back to its baseline.
   */
  getVolatileBlockBudgetSum?: () => number
  /**
   * Absolute cap (tokens) on the per-turn VERBATIM history budget
   * (settings.limits.historyTokenBudget). Bounds the conversation re-sent to the
   * model each step so a large window doesn't drive runaway token spend. 0/absent
   * ⇒ the built-in {@link MAX_HISTORY_BUDGET} ceiling.
   */
  getHistoryBudgetCap?: () => number
}

export class ContextAssembler {
  constructor(
    private readonly provider: IProviderService,
    private readonly deps: ContextAssemblerDeps,
    private readonly tokens: ITokenService = tokenService
  ) {}

  /**
   * Run the compaction seam, gather + budget the volatile memory blocks, and
   * compose the system messages for a turn. Best-effort throughout: a missing
   * service, a provider without `contextWindowFor`, or a slow retrieval endpoint
   * degrades gracefully rather than failing the turn.
   */
  async assemble(input: ContextAssemblyInput): Promise<AssembledContext> {
    const { workspace, memKey, prompt, voice, island, voiceTurn } = input

    // ── Compaction seam ──────────────────────────────────────────────────
    // Structural probes keep lightweight test/custom provider + memory doubles
    // compatible while the concrete services expose the full APIs.
    const hasWindow = typeof this.provider.contextWindowFor === 'function'
    const contextWindow = hasWindow ? this.provider.contextWindowFor() : DEFAULT_CONTEXT_WINDOW
    const historyRatio = voiceTurn && VOICE_CONTEXT_TRIM_ENABLED ? VOICE_HISTORY_RATIO : TYPED_HISTORY_RATIO
    // Cap the verbatim history so a large model window can't re-send hundreds of
    // thousands of tokens of conversation on every ReAct step. A configured cap
    // (settings.limits.historyTokenBudget) wins; otherwise the built-in ceiling,
    // tighter for voice. Older turns fold into the digest, so this compresses
    // context rather than losing it.
    const cfgCap = this.deps.getHistoryBudgetCap?.() ?? 0
    const typedCap = cfgCap > 0 ? cfgCap : MAX_HISTORY_BUDGET
    const absCap = voiceTurn ? Math.min(typedCap, MAX_HISTORY_BUDGET_VOICE) : typedCap
    const historyBudget = Math.max(HISTORY_BUDGET_FLOOR, Math.min(Math.floor(contextWindow * historyRatio), absCap))

    const memory = this.deps.memory
    const compaction =
      memory && typeof memory.compactToTokenBudget === 'function'
        ? memory.compactToTokenBudget(memKey, historyBudget)
        : undefined

    // A single-session channel still over the HARD, registry-derived threshold
    // after compaction can't shed more by compacting — prompt a fresh session.
    // Only ever prompts when the window is registry-derived AND compaction ran.
    const singleSessionChannel = voiceTurn || workspace === 'telegram'
    const shouldPromptNewSession =
      singleSessionChannel &&
      hasWindow &&
      !!compaction &&
      compaction.estimatedTokens > contextWindow * COMPACT_NEW_SESSION_HARD_RATIO

    // ── Gather the volatile memory blocks ─────────────────────────────────
    // On a trivial greeting/acknowledgement turn, SKIP gathering the retrieval
    // blocks (knowledge / experience / skills): a greeting doesn't need them,
    // and skipping the gather here avoids ~a dozen SQLite queries (incl. a
    // recursive graph CTE) PER TURN plus the tokens they'd add. Identity (who
    // you serve) and the session digest (continuity) are kept — both are cheap
    // / in-memory and matter even for a short turn. Durable facts remain
    // pullable on demand via `search_knowledge`, so nothing is lost.
    const trivial = isTrivialTurn(prompt)
    const vision = this.provider.modelVision()
    const identityBlock = this.deps.identity?.contextFor(memKey, workspace) ?? ''
    // The current plan is cheap (in-memory) and continuity-relevant even on a
    // short follow-up ("continue"), so gather it always — like identity/digest,
    // unlike the SQLite-backed retrieval blocks that a trivial turn skips.
    const planBlock = this.deps.workingMemory?.planFor(memKey) ?? ''
    // Embed the query ONCE (async, LOCAL model) so knowledge recall can blend a
    // semantic-similarity score. Gated: skipped on trivial turns, when semantic
    // recall is disabled, or when the local model isn't loaded — in all those
    // cases it degrades to `undefined`, giving exactly the prior lexical recall.
    // PER-WORKSPACE EFFICIENCY: the external whatsapp surface stays LIGHT — it
    // does no query embedding (and therefore caches no vectors), so semantic
    // recall spends its budget on the owner workspaces (assistant/code/telegram)
    // where the durable knowledge actually matters.
    const semanticWorkspace = workspace !== 'whatsapp'
    const queryVector =
      !trivial && semanticWorkspace && this.deps.embeddings?.enabled()
        ? ((await this.deps.embeddings.embed([prompt]))?.[0] ?? undefined)
        : undefined
    const knowledgeBlock = trivial ? '' : (this.deps.knowledge?.contextFor(memKey, workspace, prompt, queryVector) ?? '')
    const profileBlock = trivial ? '' : (this.deps.getProfileContext?.(workspace) ?? '')
    const skillBlock = trivial ? '' : (this.deps.getSkillContext?.(workspace, prompt) ?? '')
    const experienceBlock = trivial ? '' : (this.deps.episodes?.experienceFor(memKey, workspace, prompt, queryVector) ?? '')
    const recipeBlock = trivial ? '' : (this.deps.getRecipeContext?.(workspace) ?? '')
    const digest = memory?.digest(memKey) ?? ''
    const cwd = this.deps.getCwd?.()

    // ── ONE shared budget across all six blocks, by priority ───────────────
    const candidates: VolatileBlock[] = [
      { kind: 'identity', text: identityBlock },
      { kind: 'plan', text: planBlock },
      { kind: 'knowledge', text: knowledgeBlock },
      { kind: 'profile', text: profileBlock },
      { kind: 'skill', text: skillBlock },
      { kind: 'experience', text: experienceBlock },
      { kind: 'recipe', text: recipeBlock },
      // Count the digest at its rendered size (it is wrapped with a heading).
      { kind: 'digest', text: digest, rendered: digest ? `${DIGEST_HEADING}\n${digest}` : '' }
    ]
    // Derive the shared ceiling from the configured per-block budgets (+ headroom
    // for the un-budgeted identity/skill/retrieval blocks) so it never clips
    // configured recall; falls back to the baseline ceiling when unknown.
    const blockBudgetSum = this.deps.getVolatileBlockBudgetSum?.() ?? 0
    const minCeiling = blockBudgetSum > 0 ? blockBudgetSum + VOLATILE_UNBUDGETED_HEADROOM : 0
    const admitted = budgetVolatileBlocks(candidates, volatileBudgetFor(contextWindow, minCeiling), this.tokens)

    // ── Compose the cache-friendly stable/volatile split ───────────────────
    const { stable, volatile } = composeSystemPrompt({
      workspace,
      voice,
      island,
      cwd,
      vision,
      identityBlock: admitted.has('identity') ? identityBlock : '',
      planBlock: admitted.has('plan') ? planBlock : '',
      skillBlock: admitted.has('skill') ? skillBlock : '',
      knowledgeBlock: admitted.has('knowledge') ? knowledgeBlock : '',
      profileBlock: admitted.has('profile') ? profileBlock : '',
      experienceBlock: admitted.has('experience') ? experienceBlock : '',
      recipeBlock: admitted.has('recipe') ? recipeBlock : '',
      digest: admitted.has('digest') ? digest : ''
    })

    // Emit stable + volatile as separate system messages so only the stable
    // prefix carries the provider's prompt-cache breakpoint (KV-cache).
    const systemMessages: ChatMessage[] = [{ role: 'system', content: stable }]
    if (volatile) systemMessages.push({ role: 'system', content: volatile })

    // Per-component token estimate for the context-meter hover: the base system
    // prompt (stable prefix), the injected memory blocks, and the skills block.
    // Only ADMITTED blocks are counted (a dropped block cost nothing this turn).
    const tk = (s: string): number => (s && s.trim() ? this.tokens.countText(s) : 0)
    const skillsTokens = admitted.has('skill') ? tk(skillBlock) : 0
    const memoryTokens =
      (admitted.has('identity') ? tk(identityBlock) : 0) +
      (admitted.has('plan') ? tk(planBlock) : 0) +
      (admitted.has('digest') ? tk(digest) : 0) +
      (admitted.has('knowledge') ? tk(knowledgeBlock) : 0) +
      (admitted.has('profile') ? tk(profileBlock) : 0) +
      (admitted.has('experience') ? tk(experienceBlock) : 0) +
      (admitted.has('recipe') ? tk(recipeBlock) : 0)

    return {
      systemMessages,
      contextWindow,
      historyRatio,
      historyBudget,
      trimEnabled: VOICE_CONTEXT_TRIM_ENABLED,
      compaction,
      shouldPromptNewSession,
      breakdown: { systemPrompt: tk(stable), memory: memoryTokens, skills: skillsTokens }
    }
  }
}
