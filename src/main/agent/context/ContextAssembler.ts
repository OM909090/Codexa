import type { ChatMessage, WorkspaceId } from '@shared/types'
import type {
  IEpisodeService,
  IIdentityService,
  IKnowledgeService,
  IMemoryService,
  IProviderService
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
  identity?: IIdentityService
  knowledge?: IKnowledgeService
  episodes?: IEpisodeService
  getCwd?: () => string
  getSkillContext?: (workspace: WorkspaceId) => string
  /**
   * Sum of the CONFIGURED per-block memory budgets (digest + knowledge +
   * experience). Used to raise the shared volatile ceiling so it never clips
   * what the owner explicitly configured (throughput safety). Optional — when
   * absent the ceiling falls back to its baseline.
   */
  getVolatileBlockBudgetSum?: () => number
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
    const historyBudget = Math.max(HISTORY_BUDGET_FLOOR, Math.floor(contextWindow * historyRatio))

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
    const knowledgeBlock = trivial ? '' : (this.deps.knowledge?.contextFor(memKey, workspace, prompt) ?? '')
    const skillBlock = trivial ? '' : (this.deps.getSkillContext?.(workspace) ?? '')
    const experienceBlock = trivial ? '' : (this.deps.episodes?.experienceFor(memKey, workspace, prompt) ?? '')
    const digest = memory?.digest(memKey) ?? ''
    const cwd = this.deps.getCwd?.()

    // ── ONE shared budget across all six blocks, by priority ───────────────
    const candidates: VolatileBlock[] = [
      { kind: 'identity', text: identityBlock },
      { kind: 'knowledge', text: knowledgeBlock },
      { kind: 'skill', text: skillBlock },
      { kind: 'experience', text: experienceBlock },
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
      skillBlock: admitted.has('skill') ? skillBlock : '',
      knowledgeBlock: admitted.has('knowledge') ? knowledgeBlock : '',
      experienceBlock: admitted.has('experience') ? experienceBlock : '',
      digest: admitted.has('digest') ? digest : ''
    })

    // Emit stable + volatile as separate system messages so only the stable
    // prefix carries the provider's prompt-cache breakpoint (KV-cache).
    const systemMessages: ChatMessage[] = [{ role: 'system', content: stable }]
    if (volatile) systemMessages.push({ role: 'system', content: volatile })

    return {
      systemMessages,
      contextWindow,
      historyRatio,
      historyBudget,
      trimEnabled: VOICE_CONTEXT_TRIM_ENABLED,
      compaction,
      shouldPromptNewSession
    }
  }
}
