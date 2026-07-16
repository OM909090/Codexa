import type { ChatMessage, WorkspaceId } from '@shared/types'
import type {
  IEpisodeService,
  IIdentityService,
  IKnowledgeService,
  IMemoryService,
  IProviderService,
  IRetrievalService,
  RetrievedMemory
} from '../../contracts'
import { tokenService, type ITokenService } from '../../provider/TokenService'
import { composeSystemPrompt, DIGEST_HEADING } from './systemPrompt'
import { budgetVolatileBlocks, volatileBudgetFor, type VolatileBlock } from './volatileBudget'

/**
 * ContextAssembler — the "context engine" seam that turns a turn's inputs into
 * the system messages sent to the model. It owns three concerns the ReAct loop
 * should not:
 *   1. system-prompt assembly (via the pure `composeSystemPrompt`);
 *   2. gathering + budgeting the volatile memory blocks (identity, knowledge,
 *      experience, skills, digest, semantic retrieval) under ONE shared cap; and
 *   3. the per-turn compaction seam (fit live history to a token budget, and
 *      decide whether a single-session channel should roll to a fresh session).
 *
 * It emits nothing and logs nothing — it returns an {@link AssembledContext} and
 * lets the Orchestrator own the event bus + logger (so notices/logs keep their
 * existing shape and scope). All token estimates go through `tokenService`.
 */

/** Default context window when the provider exposes no `contextWindowFor`. */
const DEFAULT_CONTEXT_WINDOW = 128_000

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
  /** System messages to prepend: stable prefix, volatile suffix, optional retrieval. */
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
  retrieval?: IRetrievalService
  getCwd?: () => string
  getSkillContext?: (workspace: WorkspaceId) => string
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
    const { workspace, memKey, prompt, voice, island, voiceTurn, signal } = input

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
    const vision = this.provider.modelVision()
    const identityBlock = this.deps.identity?.contextFor(memKey, workspace) ?? ''
    const knowledgeBlock = this.deps.knowledge?.contextFor(memKey, workspace, prompt) ?? ''
    const skillBlock = this.deps.getSkillContext?.(workspace) ?? ''
    const experienceBlock = this.deps.episodes?.experienceFor(memKey, workspace, prompt) ?? ''
    const digest = memory?.digest(memKey) ?? ''
    const retrievalBlock = await this.retrievalBlock(memKey, prompt, signal)
    const cwd = this.deps.getCwd?.()

    // ── ONE shared budget across all six blocks, by priority ───────────────
    const candidates: VolatileBlock[] = [
      { kind: 'identity', text: identityBlock },
      { kind: 'knowledge', text: knowledgeBlock },
      { kind: 'skill', text: skillBlock },
      { kind: 'experience', text: experienceBlock },
      // Count the digest at its rendered size (it is wrapped with a heading).
      { kind: 'digest', text: digest, rendered: digest ? `${DIGEST_HEADING}\n${digest}` : '' },
      { kind: 'retrieval', text: retrievalBlock }
    ]
    const admitted = budgetVolatileBlocks(candidates, volatileBudgetFor(contextWindow), this.tokens)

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
    // prefix carries the provider's prompt-cache breakpoint (KV-cache). The
    // semantically-retrieved block rides as its own uncached message after them.
    const systemMessages: ChatMessage[] = [{ role: 'system', content: stable }]
    if (volatile) systemMessages.push({ role: 'system', content: volatile })
    if (retrievalBlock && admitted.has('retrieval')) {
      systemMessages.push({ role: 'system', content: retrievalBlock })
    }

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

  /**
   * Best-effort semantic-retrieval block for this prompt, plus fire-and-forget
   * indexing of the prompt for future retrieval. Bounded so a slow/misconfigured
   * embeddings endpoint can never stall the turn. Returns '' when retrieval is
   * disabled, times out, or finds nothing.
   */
  private async retrievalBlock(memKey: string, prompt: string, signal: AbortSignal): Promise<string> {
    const retrieval = this.deps.retrieval
    if (!retrieval?.enabled()) return ''
    let block = ''
    try {
      const mems = await Promise.race([
        retrieval.retrieve(memKey, prompt, undefined, signal),
        new Promise<RetrievedMemory[]>((resolve) => setTimeout(() => resolve([]), 4_000))
      ])
      if (mems.length > 0) {
        block =
          '## Relevant memories (semantically retrieved)\n' +
          'The most relevant things from earlier in your work with this user, matched by meaning:\n' +
          mems.map((m) => `- ${m.role === 'assistant' ? 'You said' : 'User said'}: ${m.text}`).join('\n')
      }
    } catch {
      /* retrieval is best-effort — never block or fail a turn on it */
    }
    // Index the prompt for future retrieval whenever retrieval is enabled,
    // regardless of whether this lookup returned anything (fire-and-forget).
    void retrieval.index(memKey, [{ role: 'user', text: prompt }]).catch(() => undefined)
    return block
  }
}
