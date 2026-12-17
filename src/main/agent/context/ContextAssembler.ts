import { sessionIdForScopeKey, type ChatMessage, type CompactionReason, type WorkspaceId } from '@shared/types'
import { isMasterConversation, WA_MASTER_CONVERSATION_ID } from '@shared/waMaster'
import type {
  IEmbeddingService,
  IEpisodeService,
  IIdentityService,
  IKnowledgeService,
  IMemoryService,
  IProviderService,
  IWorkingMemoryService
} from '../../contracts'
import { tokenService, estimateMessageTokens, type ITokenService } from '../../provider/TokenService'
import { warmModelWithin } from '../../provider/warmWithin'
import { composeSystemPrompt, DIGEST_HEADING } from './systemPrompt'
import { summarizeForCompaction } from './compactionSummarizer'
import { createLogger } from '@shared/logger'

const log = createLogger('context:assembler')
import {
  digestBudgetFor,
  budgetVolatileBlocks,
  fitTextToTokens,
  volatileAllowanceFor,
  workspaceTreeBudgetFor,
  initialContextBudgetFor,
  needsCompactPrompt,
  needsMinimalTools,
  VOLATILE_UNBUDGETED_HEADROOM,
  type VolatileBlock
} from './volatileBudget'
import { isTrivialTurn } from './triviality'
import { clampCalibration } from './contextLedger'
import { isExplicitSkillBlock } from '../../marketplace/skillIndex'
import type { LazyGroupId } from '../tools/toolGroups'
import { embedQueryWithin, QUERY_EMBED_DEADLINE_MS } from '../../memory/embedding/embedWithin'
import {
  MAIN_AGENT_ID,
  agentPrivateDir as agentPrivateDirFor,
  sharedArtifactDir
} from '../agentWorkspace'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { perUserSubdir, workspaceRootDirs } from '../tools/workspaceRoots'
import { renderDossier } from '../../services/whatsapp/contactDossier'
import { currentSandbox, currentWorktreeRoot } from '../../core/correlation'

/**
 * Annotate absolute paths in remembered memory that sit OUTSIDE this
 * workspace's relative-path base: the jailed file/search tools will refuse
 * them, and a model that tries read_file first wastes a turn probing. One
 * appended note (not inline edits — the block is fenced untrusted data) says
 * to verify via run_command instead. Exported for tests.
 */
export function annotateOutOfJailPaths(text: string, cwd: string): string {
  if (!text.trim() || !cwd || !cwd.startsWith('/')) return text
  const abs = [...new Set((text.match(/\/(?:[\w.-]+\/)+[\w.-]*/g) ?? []))]
    .filter((p) => p !== cwd && !p.startsWith(cwd.endsWith('/') ? cwd : cwd + '/'))
  if (abs.length === 0) return text
  return (
    text +
    `\n\n[path note: memory names ${abs.length > 3 ? 'several absolute paths' : `path(s) ${abs.join(', ')}`} outside your working folder \`${cwd}\` — jailed file/search tools will refuse them. Verify with run_command "test -f" before claiming they exist; ask the owner to open that folder if you need first-class file access.]`
  )
}

/** The per-chat folder of a WhatsApp conversation (same derivation as the file
 *  tools' `rootFor`), or null for every other surface. */
function whatsAppChatDir(workspace: WorkspaceId, memKey: string): string | null {
  if (workspace !== 'whatsapp') return null
  const hash = memKey.indexOf('#')
  const conversationId = hash >= 0 ? memKey.slice(hash + 1) : ''
  // Every master session shares the ONE master workspace folder (files, notes,
  // captures persist across sessions); only the agent CONTEXT is per session.
  const sub = perUserSubdir('whatsapp', isMasterConversation(conversationId) ? WA_MASTER_CONVERSATION_ID : conversationId)
  return sub ? join(workspaceRootDirs(homedir()).whatsapp, sub) : null
}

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

/** Floor for the fitted per-turn history budget (never starve a tiny window). */
const HISTORY_BUDGET_FLOOR = 2_000

/**
 * THE CONTEXT STRATEGY — send everything, then compact at 85% of usable, keeping 10%.
 *
 * Every typed turn re-sends the ENTIRE conversation verbatim. There is no
 * per-turn history cap: turn 1 and turn 501 both carry the whole transcript, so
 * the model's recall of its own work is never a function of how long the session
 * has run. Prompt caching makes the re-sent prefix cheap (it is byte-stable step
 * to step), which is what makes this affordable.
 *
 * The single exception is the CEILING. "Usable" is the window minus the reply
 * reserve and a safety margin. When the calibrated whole context (system + tools +
 * memory + history, see `contextLedger.ts`) reaches {@link COMPACT_TRIGGER_RATIO}
 * (85%) of it — at a turn start OR between two steps of a long run — one
 * compaction cycle folds the older turns into an LLM-written summary and keeps
 * the most recent {@link COMPACT_TARGET_RATIO} (10% of usable) verbatim. The
 * context then restarts from overhead + summary + that tail (the post-compaction
 * baseline the meter shows) and fills again. On a 1M-window model: fill to
 * ~820k → compact to ~140k → repeat.
 *
 * WHAT THIS REPLACED, and why the replacement is simpler: history used to be
 * fitted to a per-turn budget (a window-scaled cap, an absolute ceiling, a
 * configured cap, a carryover floor, and a learned estimate-scale calibration —
 * five interacting knobs). Their combined effect was that a long session sent a
 * FRACTION of itself every turn while the meter and the trigger disagreed about
 * how full it was. One rule replaces all of it, and the rule is legible from the
 * two constants below.
 *
 * Trade-off, stated plainly: a request near the trigger is large (~85% of the usable
 * window) and models attend less reliably to the middle of a very long context.
 * This deliberately favours completeness over cost and over that recall curve —
 * the failure it removes (the agent not knowing what it already did) is worse
 * than the one it accepts.
 *
 * VOICE / island turns follow this rule EXACTLY as typed turns do. They used to
 * carry a second, much tighter budget (a fixed ~16k history ceiling) so a
 * spoken turn would reach its first token sooner — but the ceiling was ABSOLUTE,
 * so it did not relax on a bigger window: on a 1M-context model the spoken thread
 * was folded into a summary at ~2% of usable, over and over, discarding history
 * the model could have held many times over. Speaking a prompt changes how the
 * reply is rendered, not how much context the turn is allowed, so the surface no
 * longer changes any compaction arithmetic. The generate-ahead TTS path is
 * untouched.
 */
export const COMPACT_TRIGGER_RATIO = 0.85
export const COMPACT_TARGET_RATIO = 0.1

/**
 * Safety margin (tokens) `fitToContext` withholds to absorb estimator error.
 * Mirrored here so {@link compactTriggerFor} reasons about the SAME room the wire
 * actually gives history. Must stay in sync with `provider/conversation.ts`.
 */
const FIT_SAFETY_MARGIN = 2_000

/**
 * The history size (tokens) at which typed turns compact.
 *
 * WHY IT IS NOT `window * COMPACT_TRIGGER_RATIO`: the wire is the thing that
 * decides what actually gets sent, and it fits history into
 * `window − outputReserve − systemPrompt − toolSchemas − FIT_SAFETY_MARGIN`
 * (`fitToContext`). A trigger measured against the RAW window sits ABOVE that
 * ceiling — on the Anthropic wire, which reserves up to 32k for output, a 200K
 * model fitted history at ~150k while the trigger waited for 180k. The 30k gap
 * was not "unused headroom": `fitToContext` was already dropping the oldest turns
 * on every request in that band, with only an in-band `[CONTEXT NOTICE]` and NO
 * fold into the durable digest — so those turns were lost outright, and the
 * compaction report that eventually fired described turns the model had not seen
 * for a while. The meter also plateaued below 100% and never reached the trigger
 * it was drawn against.
 *
 * So the hysteresis ratio is applied to the room history REALLY has. Compaction
 * now always fires before the wire starts trimming, which is the whole point:
 * evicted turns go through the digest instead of being discarded.
 *
 * Exported pure so the assembler and the tests compute the identical number.
 */
export function historyRoomFor(contextWindow: number, fixedOverhead: number, outputReserve: number): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW
  const overhead = Number.isFinite(fixedOverhead) && fixedOverhead > 0 ? fixedOverhead : 0
  const output = Number.isFinite(outputReserve) && outputReserve > 0 ? outputReserve : 0
  return Math.max(0, win - output - overhead - FIT_SAFETY_MARGIN)
}

/**
 * USABLE context capacity (tokens) — the runtime spec's denominator for the
 * live-context meter: `usable = window − reserved_output − safety_margin`.
 *
 * The reply allowance and the estimator safety margin are the room a request must
 * always leave free. The fixed prompt/tool/memory overhead is deliberately NOT
 * subtracted here — that overhead is PART of the live context measured against
 * this capacity, not a reduction of it. The meter bar fills toward this number
 * and compaction fires at {@link COMPACT_TRIGGER_RATIO} (85%) of it.
 */
export function usableContextFor(contextWindow: number, outputReserve: number): number {
  const win = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW
  const output = Number.isFinite(outputReserve) && outputReserve > 0 ? outputReserve : 0
  return Math.max(HISTORY_BUDGET_FLOOR, win - output - FIT_SAFETY_MARGIN)
}

/**
 * The LIVE-CONTEXT size (fixed overhead + durable history) at which a typed turn
 * compacts: 85% of {@link usableContextFor}. This is the tick the meter draws its
 * "compacts at" line at, on the SAME axis the bar fills — so the gauge reaching it
 * means compaction fires. Exported pure so the assembler, the meter and the tests
 * compute the identical number.
 */
export function compactThresholdFor(contextWindow: number, outputReserve: number): number {
  return Math.max(HISTORY_BUDGET_FLOOR, Math.floor(usableContextFor(contextWindow, outputReserve) * COMPACT_TRIGGER_RATIO))
}

/**
 * The HISTORY-axis trigger: the live-context threshold MINUS the fixed overhead,
 * so `liveHistoryTokens >= compactTriggerFor(...)` is exactly
 * `overhead + liveHistoryTokens >= compactThresholdFor(...)`. `fixedOverhead` is
 * the measured system-prompt + tools + volatile-memory cost of this turn. Floored
 * at the verbatim-history floor so a tiny window never compacts on every turn.
 */
export function compactTriggerFor(contextWindow: number, fixedOverhead: number, outputReserve: number): number {
  const overhead = Number.isFinite(fixedOverhead) && fixedOverhead > 0 ? fixedOverhead : 0
  return Math.max(HISTORY_BUDGET_FLOOR, compactThresholdFor(contextWindow, outputReserve) - overhead)
}

/**
 * The post-compaction CARRYOVER target (history axis): 10% of the SAME
 * {@link usableContextFor} capacity the 85% trigger is a fraction of.
 *
 * Sharing ONE base is the point. If the trigger and the target are fractions of
 * different numbers, "compacts at 85%, keeps 10%" stops being literally true and
 * one cycle can feel like a wipe. Both now read off `usable`, so the pair is
 * exactly 85% / 10% of the same capacity. `fixedOverhead` is accepted for
 * signature symmetry with {@link compactTriggerFor} but deliberately unused: the
 * carryover is a HISTORY size, and the overhead rides on top of it either way.
 *
 * Exported pure so the assembler, the meter and the tests agree exactly.
 */
export function compactTargetFor(contextWindow: number, fixedOverhead: number, outputReserve: number): number {
  const usable = usableContextFor(contextWindow, outputReserve)
  const target = Math.max(HISTORY_BUDGET_FLOOR, Math.floor(usable * COMPACT_TARGET_RATIO))
  // NEVER above the trigger. On a pathologically small window (e.g. 32k with 16k
  // of prompt+tool overhead) 10% of usable can exceed the history trigger, and
  // compacting "down to" a budget larger than the trigger is a no-op that would
  // leave the window over the line every turn. Clamping keeps the invariant
  // `target ≤ trigger` on every window size.
  return Math.min(target, compactTriggerFor(contextWindow, fixedOverhead, outputReserve))
}

/**
 * Hard fraction of the window above which a SINGLE-SESSION channel (voice/island
 * + the one continuing Telegram session) — whose fitted context, AFTER the
 * per-turn compaction, STILL exceeds this line — is prompted to roll into a
 * fresh session. Always derived from `provider.contextWindowFor()`, never a
 * hardcoded token count.
 */
const COMPACT_NEW_SESSION_HARD_RATIO = 0.9

/**
 * Fraction of {@link COMPACT_TRIGGER_RATIO} at which the provider-reported
 * overflow BACKSTOP may fire. The backstop cannot distinguish a transient one-off
 * payload (screenshot, full tool result) from a genuinely mis-estimated thread by
 * looking at the last request's real input alone, so it is allowed to act on the
 * estimate's *proximity* to the line instead. 0.75 keeps the safety net armed for
 * a real under-count (within a quarter of the trigger, a mis-estimate this size
 * is plausible) while never letting a healthy thread be folded by one spike.
 * NOT a calibration dial — the calibration ratio (contextLedger) is the primary
 * correction for that; this is a backstop-only guard.
 */
const BACKSTOP_ESTIMATE_FRACTION = 0.75

// REMOVED: COMPACT_HARD_OVERFLOW_RATIO (0.92 of the RAW window). The backstop on
// the provider's real input is now measured against the USABLE capacity — the same
// denominator as everything else — and fires only when the real input reached it,
// i.e. the next request would not fit. With the estimate calibrated against real
// usage (`contextLedger.ts`) the primary trigger no longer under-counts, so the
// backstop is a rare safety net rather than a second, disagreeing gate.
//
// REMOVED with the strategy change (kept as a note so the deletion is explained
// rather than looking like an oversight):
//   • COMPACT_MIN_CARRYOVER_OF_TRIGGER — a floor that raised the carryover to 30%
//     of the trigger, to soften a cliff caused by the target and the trigger being
//     fractions of DIFFERENT numbers. `compactTargetFor` shares the trigger's base,
//     so 10% now means 10% of the ceiling and needs no correction on top.
//   • MIN/MAX_ESTIMATE_SCALE + calibratedTrigger — mapped the trigger from
//     real-token space into local-estimate space using a learned ratio, because the
//     compact-or-not decision was made INSIDE MemoryService against a local
//     estimate. The decision now happens in the seam below against the provider's
//     REPORTED input, so there is no estimate to calibrate.

/** Everything the Orchestrator needs from a turn's context assembly. */
export interface AssembledContext {
  /** System messages to prepend: stable prefix + volatile suffix. */
  systemMessages: ChatMessage[]
  /** Model context window used (registry value or the default fallback). */
  contextWindow: number
  /**
   * The TOTAL-input token count at which this turn compacts — the history
   * trigger plus the fixed prompt/tool/output overhead that rides with it.
   *
   * This is the number the renderer's meter marks so the gauge can show WHERE
   * compaction fires. The meter divides fill by the RAW window, but the usable
   * ceiling is lower (output reserve + prompt + tools + margin are subtracted),
   * so without this the bar looks like it "never fills". Emitted, not
   * re-derived in the renderer, so main stays the single source of truth.
   */
  compactionThreshold: number
  /**
   * USABLE context capacity (tokens): `window − reserved_output − safety_margin`.
   * The DENOMINATOR the live-context meter fills toward — the effective capacity a
   * request can actually occupy, not the raw window. {@link compactionThreshold} is
   * 85% of this, so the gauge reading 85% means compaction fires now.
   */
  usableContext: number
  /** The carryover target this turn's seam fitted to, in tokens. */
  historyBudget: number
  /** Live history size (tokens, local estimate) AFTER this turn's compaction
   *  seam — the number the hysteresis trigger is measured against. Surfaced so
   *  the meter can show what actually trips compaction (it can diverge from the
   *  provider-reported input the % gauge divides by). */
  historyTokens: number
  /** History-side trigger (tokens): the live history size at which a turn
   *  compacts. The meter marks `compactionThreshold` (this plus the fixed
   *  overhead); this is its history-only component. */
  historyTrigger: number
  /** Result of the per-turn compaction seam (undefined when nothing was compacted).
   *  Carries the evicted turns + the pre-compaction digest so the Orchestrator
   *  can asynchronously produce an LLM summary of what was dropped. */
  compaction?: {
    compactedMessages: number
    estimatedTokens: number
    evicted?: ChatMessage[]
    priorDigest?: string
    /** Why this cycle ran. */
    reason: CompactionReason
    /** Digest generation right after the fold (guards a deferred summary apply). */
    generation?: number
    /** The LLM summary produced INSIDE the seam (already applied to the digest and
     *  already in this turn's context). Present ⇒ the Orchestrator reports it
     *  directly instead of launching a second, duplicate summarizer call. */
    llmSummary?: string
    llmSummaryModel?: string
    /** The summarizer's own provider usage (real spend, not context). */
    summaryUsage?: { inputTokens: number; outputTokens: number; reasoningTokens?: number; cachedTokens?: number }
    /** Why an attempted in-seam summary did not land (the deterministic digest stays). */
    summarySkipReason?: string
    /** True when the summary is deliberately left to the Orchestrator (voice:
     *  latency first — it runs detached and is applied when it lands). */
    summaryDeferred?: boolean
  }
  /** Local estimate of the system messages exactly as they will be sent. */
  systemTokens: number
  /** `systemTokens` + the tool schemas — the fixed per-step overhead (local). */
  overheadTokens: number
  /** Calibration ratio applied to local estimates this turn (1 = uncalibrated). */
  calibration: number
  /** Calibrated whole context (overhead + history) BEFORE the compaction seam. */
  contextBefore: number
  /** Calibrated whole context AFTER the seam — the post-compaction baseline. */
  contextAfter: number
  /** True when a single-session channel is still over the hard threshold post-compaction. */
  shouldPromptNewSession: boolean
  /** Local token estimate of the fixed prompt-side context this turn — surfaced
   *  in the renderer's context-meter hover so the owner sees where tokens go. */
  breakdown: { systemPrompt: number; memory: number; skills: number }
  /**
   * Window-derived ceiling for the system prompt + volatile memory blocks — see
   * `initialContextBudgetFor`. Enforced (not advisory): the volatile allowance is
   * computed as `budget − measured prompt cost`.
   */
  initialContextBudget: number
  /**
   * True when the window is small enough that even the CORE tool set is too
   * expensive, so the catalog is cut to `MINIMAL_TOOL_NAMES`. Read by the
   * Orchestrator, which owns the tool list.
   */
  minimalTools: boolean
  /**
   * True when the model's window forced the COMPACT prompt tier. The Orchestrator
   * reads this to ALSO force the core-only tool catalog: on a small window the
   * prompt trim alone is not enough, because the lean tool schemas are themselves
   * larger than the prompt.
   */
  compactPrompt: boolean
  /** Effective relative-path base for this turn's workspace (same resolver the
   * file/shell/search tools use). Optional in fakes. */
  workingDirectory?: string
  /** This session's agent-private + shared dirs (absolute). Optional in fakes. */
  agentPrivateDir?: string
  agentSharedDir?: string
  /** Volatile blocks that were admitted this turn (their text is in the volatile
   *  system message). */
  admittedBlocks?: string[]
  /** Volatile blocks that had content but lost the budget race. */
  omittedBlocks?: string[]
  /** Admitted volatile blocks with exact text + token/char sizes (debug/capture). */
  memoryBlocks?: Array<{ kind: string; tokens: number; chars: number; text: string }>
}

/** Per-turn inputs the assembler needs (a projection of the run's RunOptions). */
export interface ContextAssemblyInput {
  /**
   * Whether LLM compaction is enabled (`settings.limits.llmCompaction`).
   *
   * When true and a compaction fires, the assembler AWAITS the summary inside the
   * seam so THIS turn's context already carries it. Passed in rather than read
   * here because the Orchestrator owns the live limits. Absent ⇒ treated as on.
   */
  llmCompaction?: boolean
  workspace: WorkspaceId
  /** Resolved model for this run; all capacity/vision/compaction sizing uses it. */
  model?: string
  /** Agent-selected reasoning effort, passed to the compaction summarizer. */
  reasoningEffort?: import('@shared/settings').ReasoningEffort
  /** Memory/conversation scope (already resolved from RunOptions.memoryKey). */
  memKey: string
  prompt: string
  /** Steering-stripped user text for triviality detection (prevents WhatsApp/Telegram envelopes from bypassing isTrivialTurn). */
  cleanPrompt?: string
  voice: boolean
  island: boolean
  /** voice || island — drives the tighter history budget + single-session gating. */
  voiceTurn: boolean
  /**
   * Local token estimate of the TOOL SCHEMAS this turn will send.
   *
   * The Orchestrator owns the tool catalog (which lazy groups are active, which
   * tier a small window forces), so it measures the set and passes the number in.
   * The assembler needs it because the wire bills tool schemas against the same
   * window as history — see `compactTriggerFor`, which cannot land below the
   * wire's fitting ceiling without knowing this. 0 is safe (it only makes the
   * compaction trigger later) and keeps lightweight callers/tests valid.
   */
  toolReserve?: number
  /**
   * The provider's REAL total input-token count from the conversation's most
   * recent request (the Orchestrator threads it in from `usage.inputTokens`).
   *
   * A BACKSTOP only: it includes one-off payloads the persistent context excludes,
   * so it forces a compaction only once it reached the usable capacity. The
   * decision itself runs on the calibrated persistent context (see `calibration`),
   * which is the number the meter shows.
   */
  lastInputTokens?: number
  /**
   * Real ÷ estimated input ratio for this conversation (see `contextLedger.ts`).
   * Every local estimate the decision uses is multiplied by it, so the trigger
   * fires on the same calibrated number the meter shows. Absent ⇒ 1.
   */
  calibration?: number
  /**
   * Compact NOW regardless of the threshold: `mid_run` (the context crossed the
   * line between two steps of a long run) or `context_exhausted` (the provider
   * rejected the request as too large). Same pipeline as a threshold compaction —
   * fold, LLM summary, fresh digest in the system prompt — only the trigger differs.
   */
  force?: 'mid_run' | 'context_exhausted'
  /** The request being continued, quoted by the continuation anchor when a forced
   *  compaction leaves the window mid tool-chain (normally the run's prompt). */
  anchor?: string
  /**
   * LIVE RUNTIME role prompt (voice main assistant / background task). Replaces
   * the workspace base; the memory blocks are still gathered and budgeted as for
   * any turn. See `composeSystemPrompt`'s `live`.
   */
  live?: { role: 'main' | 'worker'; base: string; volatile: string }
  /** True when this turn was relayed from an owner workspace (assistant/code/telegram). */
  ownerRelay?: boolean
  /** A subagent team member's role + coordination contract (stable for the run). */
  teamBlock?: string
  /** True when the Code workspace is running in Collaborative Mode. */
  collabMode?: boolean
  /**
   * True when this run is in Code Mode (code workspace, owner-enabled). The
   * assembler renders the compact MCP tool index (via `getMcpToolIndex`) as a
   * guaranteed volatile block and passes the flag to `composeSystemPrompt`
   * for the CODE_MODE prompt line. Absent ⇒ off (prior behaviour).
   */
  codeMode?: boolean
  /**
   * Lazy tool groups this workspace can actually load (Orchestrator:
   * `groupsPresent` over the workspace's catalog enumeration — the same set
   * the `load_tools` menu is built from). Passed to `composeSystemPrompt`
   * so the prompt's group list is filtered to exactly these. Absent ⇒ the
   * prompt lists all groups (prior behaviour).
   */
  lazyGroups?: LazyGroupId[]
  /** A team member's own private folder + its team's shared folder (overrides the session defaults). */
  agentDirs?: { privateDir: string; sharedDir: string }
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
  /**
   * Unified memory-book index service (§5.4 index-first bootstrap). When wired,
   * every turn loads the scope's memory-book INDEX before anything else — even
   * on trivial greetings — so the agent's first response is grounded in durable
   * memory. Optional (absent ⇒ prior behaviour, no index block).
   */
  memoryBook?: {
    bootstrap(opts: { workspace: WorkspaceId | string; contactId?: string; groupId?: string }): { scope: string } | null
    renderIndex(scope: string, opts?: { maxBooks?: number }): string
  }
  /** Optional LOCAL semantic-recall service. When enabled + a model is loaded,
   *  the assembler embeds the query once and passes the vector to the retrieval
   *  blocks for a hybrid (lexical + semantic) ranking. Absent ⇒ pure lexical. */
  embeddings?: IEmbeddingService
  getCwd?: (workspace?: WorkspaceId) => string | undefined
  /** Live File Explorer snapshot for the workspace's active working directory (Turn-1 pre-injection). */
  getWorkspaceTree?: (cwd: string, opts: { maxTokens: number; maxDepth: number; maxEntries: number }) => Promise<string>
  /**
   * Tier-0 skill disclosure: the category census plus any skill matching THIS
   * turn's prompt. Takes the prompt so matching is relevance-based — the previous
   * signature received only the workspace, which is why it could do nothing but
   * concatenate skills in install order.
   */
  getSkillContext?: (workspace: WorkspaceId, prompt: string) => string
  /**
   * Code Mode's compact MCP tool index for a workspace (one line per tool,
   * rendered from the registry — see `mcpToolIndex.ts`). Called only on Code
   * Mode runs; the Orchestrator supplies it from the tool registry with a
   * surface-hash cache. Absent ⇒ no index block (prior behaviour).
   */
  getMcpToolIndex?: (workspace: WorkspaceId, prompt: string) => string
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
  getVolatileBlockBudgetSum?: (model?: string) => number
  /**
   * Absolute cap (tokens) on the per-turn VERBATIM history budget
   * (settings.limits.historyTokenBudget). Bounds the conversation re-sent to the
   * model each step so a large window doesn't drive runaway token spend. 0/absent
   * ⇒ the built-in {@link MAX_HISTORY_BUDGET} ceiling.
   */
  getHistoryBudgetCap?: () => number
  /**
   * The RESOLVED digest token budget (`digestBudgetFor(window, configured)`) — the
   * size the digest is rendered to and the LLM summary is asked to fit. Absent ⇒
   * the window-scaled default. Also the digest's reserved share of the prompt.
   */
  getDigestTokenBudget?: (model?: string) => number
}

/** Hard ceiling on the in-seam LLM summary. The turn waits for it (so the very
 *  turn that compacted runs on the good carryover), but a hung provider must not
 *  hold the turn hostage — past this the deterministic digest stands. */
const COMPACTION_SUMMARY_TIMEOUT_MS = 90_000

export { fitTextToTokens } from './volatileBudget'

/**
 * Resolve a turn's memory-book scope from its conversation key (pure, no I/O).
 *
 * Fail-closed: returns null (no index) rather than a wrong/global index when
 * the key cannot be attributed to exactly one scope. WhatsApp DM keys
 * (`whatsapp#<jid>`) resolve per-contact; a `@g.us` JID resolves to the group
 * scope even in a DM-shaped key. Owner workspaces resolve to KG_OWNER.
 */
export function parseMemoryBookScope(
  memKey: string,
  workspace: string,
  ownerPrivileged = false
): { contactId?: string; groupId?: string; owner: boolean } | null {
  if (ownerPrivileged) return { owner: true }
  const key = (memKey ?? '').trim()
  if (!key) return null
  // WhatsApp conversation keys are `whatsapp#<jid>`.
  const wa = /^whatsapp#(.+)$/.exec(key)
  if (wa?.[1]) {
    const jid = wa[1].trim()
    if (!jid) return null
    if (isMasterConversation(jid)) return { owner: true }
    if (jid.endsWith('@g.us')) return { groupId: jid, owner: false }
    return { contactId: jid, owner: false }
  }
  // Bare `whatsapp` workspace without a conversation key: no exact scope is
  // resolvable — return null rather than a global fallback (§5.4: never use an
  // unrestricted global search as a fallback for a failed scope lookup).
  if (workspace === 'whatsapp') return null
  // Owner workspaces (bare or session-scoped) share KG_OWNER.
  if (workspace === 'assistant' || workspace === 'code' || workspace === 'telegram') return { owner: true }
  return null
}

export class ContextAssembler {
  constructor(
    private readonly provider: IProviderService,
    private readonly deps: ContextAssemblerDeps,
    private readonly tokens: ITokenService = tokenService
  ) {}

  /**
   * INDEX-FIRST MEMORY-BOOK BOOTSTRAP (§5.4): load the scope's memory-book
   * index via the injected service and render it for the prompt.
   *
   * An index-load failure surfaces as a visible degraded note (NOT silent):
   * the agent is told continuity is unavailable so it treats it as missing
   * rather than inventing it. Fail-open for the TURN (never throws).
   */
  /**
   * Contact dossier for the external WhatsApp surface — bounded (≤ ~320 tokens),
   * scope-exact, fenced. Empty on every other surface or when identity has no
   * contact-visible material for this scope. Never leaks the owner's about/
   * global notes into a third-party chat.
   */
  /**
   * Owner-published shared projection — read by the external WhatsApp proxy
   * surface (and only by it). Returns `''` on owner workspaces (they already
   * read KG_OWNER directly, and this block would be noise there) and on
   * trivial turns (the proxy does not need it to say "hi").
   */
  private sharedProxyFor(externalSurface: boolean, trivial: boolean): string {
    if (!externalSurface || trivial) return ''
    const svc = this.deps.memoryBook as { renderSharedProxyIndex?: () => string } | undefined
    if (!svc || typeof svc.renderSharedProxyIndex !== 'function') return ''
    try {
      return svc.renderSharedProxyIndex()
    } catch {
      return ''
    }
  }
  private contactDossierFor(memKey: string, externalSurface: boolean): string {
    if (!externalSurface) return ''
    const identity = this.deps.identity
    if (!identity) return ''
    try {
      // Whatsapp conversation keys are `whatsapp#<jid>`; scope the lookup by the
      // exact memKey so another chat's notes can never bleed in.
      const wsScope = memKey // contextFor-style key, e.g. 'whatsapp#1234@…'
      const profile = identity.getProfile(wsScope)
      // Strictly scoped notes only — never leak unscoped global owner memories into external WhatsApp DMs.
      const scopedIdentity = identity as unknown as {
        listScopedMemories?: (s: string) => ReturnType<IIdentityService['listMemories']>
      }
      const notes =
        typeof scopedIdentity.listScopedMemories === 'function'
          ? scopedIdentity.listScopedMemories(wsScope)
          : (identity.listMemories(wsScope) ?? []).filter((m) => Boolean(m.scope && m.scope === wsScope))
      return renderDossier({
        ownerName: identity.getOwner().callMe?.trim() || identity.getOwner().name?.trim() || 'your owner',
        profile,
        notes
      }).text
    } catch {
      // Fail-open: a bad store must not take down the turn.
      return ''
    }
  }

  private memoryBookIndexFor(memKey: string, workspace: WorkspaceId, trivial = false, ownerPrivileged = false): string {
    const svc = this.deps.memoryBook
    if (!svc) return ''
    try {
      const parsed = parseMemoryBookScope(memKey, workspace, ownerPrivileged)
      if (!parsed) return ''
      const loaded = svc.bootstrap({
        workspace,
        ...(parsed.contactId ? { contactId: parsed.contactId } : {}),
        ...(parsed.groupId ? { groupId: parsed.groupId } : {}),
      })
      if (!loaded) {
        return '## Memory library\n(unavailable this turn — index load failed; treat durable continuity as missing, do not invent it)'
      }
      // Greeting turns get the busiest 8 books only (TOC_MAX_BOOKS_TRIVIAL in
      // MemoryBookService) — the full 40-book TOC cost ~981 tokens on "hi".
      return svc.renderIndex(loaded.scope, trivial ? { maxBooks: 8 } : undefined)
    } catch {
      return ''
    }
  }

  /**
   * Run the compaction seam, gather + budget the volatile memory blocks, and
   * compose the system messages for a turn. Best-effort throughout: a missing
   * service, a provider without `contextWindowFor`, or a slow retrieval endpoint
   * degrades gracefully rather than failing the turn.
   *
   * ORDER MATTERS, and it changed:
   *   1. size the window (usable capacity, the 85% threshold);
   *   2. gather the volatile blocks and compose the prompt ONCE, so the decision
   *      below uses the overhead this turn will REALLY send (it used to reserve
   *      the volatile ALLOWANCE — an upper bound — which made compaction fire
   *      several points before the meter's tick);
   *   3. decide on ONE calibrated number: k × (overhead + history) vs threshold;
   *   4. if it fires: fold, await the LLM summary (bounded), then RE-COMPOSE so
   *      this very turn carries the new digest;
   *   5. report the calibrated before/after sizes — the after is the
   *      post-compaction baseline the meter restarts from.
   */
  async assemble(input: ContextAssemblyInput): Promise<AssembledContext> {
    const { workspace, memKey, prompt, voice, island, voiceTurn } = input

    // ── 1. Size the window ───────────────────────────────────────────────
    // Discover the model's REAL capabilities before sizing anything from them.
    // `contextWindowFor` is synchronous and answers from a cache that `/models`
    // populates, so on a cold start (or right after a provider/endpoint/key change
    // flushes that cache) it returned the 200K DEFAULT for a 1M-window model — and
    // every budget below is a fraction of that number. Awaiting the warm makes the
    // budget agree with the provider. It no-ops once warm and never throws, and is
    // bounded so a provider that hangs cannot stall the turn.
    await warmModelWithin(this.provider, input.model)
    const hasWindow = typeof this.provider.contextWindowFor === 'function'
    const contextWindow = hasWindow ? this.provider.contextWindowFor(input.model) : DEFAULT_CONTEXT_WINDOW
    const k = clampCalibration(input.calibration)
    const vision = this.provider.modelVision(input.model)
    // Effective tool root FOR THIS WORKSPACE — the same resolver the file/
    // shell/search tools use (resolveWorkspaceRoot). Passing raw projectRoot
    // here made the prompt claim every workspace resolves relative to the open
    // project, while assistant/telegram/whatsapp actually resolve to their own
    // data folders — the mismatch that made models probe list_dir and misspell
    // paths for awareness questions.
    const waChatDir = whatsAppChatDir(workspace, memKey)
    const isolatedActiveRoot = currentSandbox()?.root ?? currentWorktreeRoot()
    const cwd = isolatedActiveRoot ?? waChatDir ?? this.deps.getCwd?.(workspace)
    // ONE folder key per session: the SESSION id (`ws:<ws>-<uuid>`) when the
    // scope names one — the same key the team runtime and background tasks use —
    // so a session's main agent and its helpers share one `shared/` folder. The
    // memory key (`<ws>#<session>`) used to be the key here, which split every
    // session into two sibling folders that never saw each other's handoffs.
    const sessionKey = sessionIdForScopeKey(memKey) ?? memKey
    const agentPrivateDir = input.agentDirs?.privateDir ?? waChatDir ?? agentPrivateDirFor(workspace, sessionKey, MAIN_AGENT_ID)
    const agentSharedDir =
      input.agentDirs?.sharedDir ?? (waChatDir ? join(waChatDir, 'shared') : sharedArtifactDir(workspace, sessionKey))
    const initialContextBudget = initialContextBudgetFor(contextWindow)
    const compactPrompt = needsCompactPrompt(contextWindow)
    // Measure the prompt WITHOUT any memory so the volatile allowance is enforced
    // against a real number rather than a guess.
    const isWaMaster = workspace === 'whatsapp' && isMasterConversation(memKey.includes('#') ? memKey.slice(memKey.indexOf('#') + 1) : '')
    const ownerPrivileged = Boolean(input.ownerRelay || isWaMaster)
    const basePromptTokens = this.tokens.countText(
      composeSystemPrompt({
        workspace,
        voice,
        island,
        cwd,
        vision,
        compact: compactPrompt,
        ownerPrivileged,
        agentPrivateDir,
        agentSharedDir,
        ...(input.live ? { live: input.live } : {}),
        ...(input.teamBlock ? { teamBlock: input.teamBlock } : {}),
        ...(input.collabMode ? { collabMode: true } : {}),
        ...(input.codeMode ? { codeMode: true } : {}),
        ...(input.lazyGroups ? { lazyGroups: input.lazyGroups } : {})
      }).stable
    )
    const blockBudgetSum = this.deps.getVolatileBlockBudgetSum?.(input.model) ?? 0
    const minCeiling = blockBudgetSum > 0 ? blockBudgetSum + VOLATILE_UNBUDGETED_HEADROOM : 0
    const volatileBudget = volatileAllowanceFor(contextWindow, basePromptTokens, minCeiling)
    const digestBudget = Math.max(1, Math.floor(this.deps.getDigestTokenBudget?.(input.model) ?? digestBudgetFor(contextWindow, 0)))
    // The EXACT fitting reserve both wire builders use (incl. the OpenAI 8192
    // fallback and native thinking headroom), falling back to `outputReserveFor`
    // for lightweight provider doubles that lack it.
    const outputReserve =
      (typeof this.provider.fitReserveFor === 'function' ? this.provider.fitReserveFor(input.model, input.reasoningEffort) : undefined) ??
      this.provider.outputReserveFor?.(input.model) ??
      0
    const toolReserve = Math.max(0, Math.floor(input.toolReserve ?? 0))
    // The meter's denominator and its 85% tick — ONE pair, shared by the gauge,
    // the trigger and the tests.
    const usableContext = usableContextFor(contextWindow, outputReserve)
    const compactionThreshold = compactThresholdFor(contextWindow, outputReserve)

    // ── 2. Gather the volatile blocks, compose once ───────────────────────
    // On a trivial greeting/acknowledgement turn, SKIP the retrieval blocks
    // (knowledge / experience / skills): a greeting doesn't need them, and
    // skipping avoids ~a dozen SQLite queries (incl. a recursive graph CTE) per
    // turn plus the tokens they'd add. Identity, plan, notes and the digest are
    // cheap / in-memory and matter even for a short turn ("continue").
    const trivial = isTrivialTurn(input.cleanPrompt ?? prompt)
    const isTeamSubagent = Boolean(input.teamBlock)
    const effectiveWs: WorkspaceId = ownerPrivileged ? 'assistant' : workspace
    const externalSurface = workspace === 'whatsapp' && !ownerPrivileged
    const identityBlock = this.deps.identity?.contextFor(memKey, effectiveWs) ?? ''
    const dossierBlock = this.contactDossierFor(memKey, externalSurface)
    const planBlock = this.deps.workingMemory?.planFor(memKey) ?? ''
    const notesBlock = this.deps.workingMemory?.notesBlockFor(memKey) ?? ''
    // Pre-load the live File Explorer tree of this workspace's working directory
    // from Turn 1 (even on trivial turns — cached hits cost ~0ms and prevent list_dir probes).
    const treeLimits = workspaceTreeBudgetFor(
      contextWindow,
      compactPrompt,
      Boolean(input.collabMode && workspace === 'code' && !input.teamBlock)
    )
    const workspaceTreeBlock =
      cwd && this.deps.getWorkspaceTree
        ? await this.deps.getWorkspaceTree(cwd, treeLimits).catch(() => '')
        : ''
    // Team/Collaborative subagents receive an explicit task brief + workspace tree +
    // working memory; skip harvesting heavy owner-wide KG/profile/skills/recipes/embeddings.
    const skipHeavyOwnerRecall = trivial || isTeamSubagent
    // Keep the owner's curated Memory Book index visible to team members. Heavy
    // owner-wide semantic retrieval remains disabled for subagents, but the
    // index is small and tells them which durable knowledge already exists.
    const memoryBookBlock = this.memoryBookIndexFor(memKey, effectiveWs, trivial, ownerPrivileged)
    const sharedProxyBlock = this.sharedProxyFor(externalSurface, trivial)
    const semanticWorkspace = (workspace !== 'whatsapp' || ownerPrivileged) && !isTeamSubagent
    const queryVector =
      !skipHeavyOwnerRecall && semanticWorkspace && this.deps.embeddings?.enabled()
        ? await embedQueryWithin(this.deps.embeddings, prompt, QUERY_EMBED_DEADLINE_MS, input.signal)
        : undefined
    const knowledgeBlock = skipHeavyOwnerRecall ? '' : (this.deps.knowledge?.contextFor(memKey, effectiveWs, prompt, queryVector) ?? '')
    const profileBlock =
      skipHeavyOwnerRecall || externalSurface ? '' : (this.deps.getProfileContext?.(effectiveWs) ?? '')
    const skillBlock =
      skipHeavyOwnerRecall || externalSurface ? '' : (this.deps.getSkillContext?.(effectiveWs, prompt) ?? '')
    const experienceBlock = skipHeavyOwnerRecall ? '' : (this.deps.episodes?.experienceFor(memKey, effectiveWs, prompt, queryVector) ?? '')
    const recipeBlock =
      skipHeavyOwnerRecall || externalSurface ? '' : (this.deps.getRecipeContext?.(effectiveWs) ?? '')
    // Code Mode index: the blanket MCP catalog's replacement. Skipped on
    // trivial turns (core-only tools, like the skill block) and for team
    // subagents (lean stack, no MCP index) — exactly the turns that do not
    // need it. `getMcpToolIndex` is registry-derived, so it can never name a
    // tool this workspace cannot call.
    const mcpIndexBlock =
      input.codeMode && !skipHeavyOwnerRecall ? (this.deps.getMcpToolIndex?.(effectiveWs, prompt) ?? '') : ''

    // Out-of-jail remembered paths: identity/knowledge memory often names an
    // ABSOLUTE path outside this workspace's relative base (e.g. a notebook the
    // owner saved under a different project). The jailed file/search tools will
    // refuse it — the model then loops probing. Annotate once, up front, so it
    // goes straight to run_command verification instead of read_file retries.
    const annotatedIdentity = annotateOutOfJailPaths(identityBlock, cwd ?? '')

    const tk = (s: string): number => (s && s.trim() ? this.tokens.countText(s) : 0)
    // Budget + compose for a given digest. Called once, and again after a
    // compaction (the digest changed; everything else did not).
    const build = (rawDigest: string) => {
      // THE DIGEST IS NEVER DROPPED WHOLE. It used to compete for the shared
      // volatile allowance — which `initialContextBudgetFor` caps at ~10k MINUS
      // the prompt, i.e. ~4-5k on EVERY large window — so a window-scaled digest
      // (1.5% of the window: ~15k on 1M) lost the race and vanished from the
      // prompt: the carryover a compaction had just written was never shown to the
      // model. Now, on a comfortable window, the digest has its OWN reserved share
      // (its resolved budget) outside the shared allowance; on a small window it
      // still shares the allowance but is TRUNCATED to what is left instead of
      // dropped. Either way the session's continuity reaches the model.
      const reserveDigest = !compactPrompt
      const others: VolatileBlock[] = [
        { kind: 'identity', text: annotatedIdentity },
        { kind: 'dossier', text: dossierBlock },
        { kind: 'sharedproxy', text: sharedProxyBlock },
        { kind: 'workspacetree', text: workspaceTreeBlock },
        { kind: 'plan', text: planBlock },
        { kind: 'notes', text: notesBlock },
        { kind: 'memorybook', text: memoryBookBlock },
        { kind: 'knowledge', text: knowledgeBlock },
        { kind: 'profile', text: profileBlock },
        { kind: 'skill', text: skillBlock, guaranteed: isExplicitSkillBlock(skillBlock) },
        { kind: 'experience', text: experienceBlock },
        { kind: 'recipe', text: recipeBlock },
        // Code Mode index: GUARANTEED when present — it replaces the blanket
        // MCP schemas, so dropping it for budget would leave the run with
        // neither the index nor the tools. Bounded at the source
        // (MCP_INDEX_MAX_CHARS), so guaranteeing it cannot bloat the prompt.
        { kind: 'mcpindex', text: mcpIndexBlock, guaranteed: mcpIndexBlock.trim().length > 0 }
      ]
      const candidates: VolatileBlock[] = reserveDigest
        ? others
        : [...others, { kind: 'digest', text: rawDigest, rendered: rawDigest ? `${DIGEST_HEADING}\n${rawDigest}` : '' }]
      const admitted = budgetVolatileBlocks(candidates, volatileBudget, this.tokens)
      let digest = ''
      if (rawDigest.trim()) {
        if (reserveDigest) {
          digest = fitTextToTokens(rawDigest, digestBudget, this.tokens)
        } else if (admitted.has('digest')) {
          digest = rawDigest
        } else {
          const spent = others.reduce((n, b) => n + (admitted.has(b.kind) ? tk(b.text) : 0), 0)
          const left = volatileBudget - spent - tk(DIGEST_HEADING)
          // Below ~200 tokens a truncated summary is noise — report it omitted.
          if (left >= 200) digest = fitTextToTokens(rawDigest, left, this.tokens)
        }
        if (digest) admitted.add('digest')
        else admitted.delete('digest')
      }
      // Blocks that HAD content but lost the budget race. The model is told which
      // ones, so a missing block reads as "context is missing, go verify" rather
      // than being invisible — an unaware model invents the gap.
      const omittedBlocks = [...others, { kind: 'digest' as const, text: rawDigest }]
        .filter((c) => c.text.trim().length > 0 && !admitted.has(c.kind))
        .map((c) => c.kind)
      const { stable, volatile } = composeSystemPrompt({
        workspace,
        voice,
        island,
        cwd,
        vision,
        agentPrivateDir,
        agentSharedDir,
        identityBlock: admitted.has('identity') ? annotatedIdentity : '',
        planBlock: admitted.has('plan') ? planBlock : '',
        notesBlock: admitted.has('notes') ? notesBlock : '',
        ownerPrivileged,
        dossierBlock: admitted.has('dossier') ? dossierBlock : '',
        sharedProxyBlock: admitted.has('sharedproxy') ? sharedProxyBlock : '',
        workspaceTreeBlock: admitted.has('workspacetree') ? workspaceTreeBlock : '',
        memoryBookBlock: admitted.has('memorybook') ? memoryBookBlock : '',
        skillBlock: admitted.has('skill') ? skillBlock : '',
        knowledgeBlock: admitted.has('knowledge') ? knowledgeBlock : '',
        profileBlock: admitted.has('profile') ? profileBlock : '',
        experienceBlock: admitted.has('experience') ? experienceBlock : '',
        recipeBlock: admitted.has('recipe') ? recipeBlock : '',
        digest,
        omittedBlocks,
        compact: compactPrompt,
        ...(input.live ? { live: input.live } : {}),
        ...(input.teamBlock ? { teamBlock: input.teamBlock } : {}),
        ...(input.collabMode ? { collabMode: true } : {}),
        ...(input.codeMode ? { codeMode: true } : {}),
        ...(input.lazyGroups ? { lazyGroups: input.lazyGroups } : {}),
        mcpIndexBlock: admitted.has('mcpindex') ? mcpIndexBlock : ''
      })
      // Stable + volatile as separate system messages so only the stable prefix
      // carries the provider's prompt-cache breakpoint.
      const systemMessages: ChatMessage[] = [{ role: 'system', content: stable }]
      if (volatile) systemMessages.push({ role: 'system', content: volatile })
      const blockText: Record<string, string> = {
        identity: annotatedIdentity,
        plan: planBlock,
        notes: notesBlock,
        dossier: dossierBlock,
        sharedproxy: sharedProxyBlock,
        workspacetree: workspaceTreeBlock,
        memorybook: memoryBookBlock,
        knowledge: knowledgeBlock,
        profile: profileBlock,
        skill: skillBlock,
        experience: experienceBlock,
        recipe: recipeBlock,
        mcpindex: mcpIndexBlock,
        digest
      }
      const memoryBlocks = [...admitted]
        .map((kind) => ({ kind: String(kind), tokens: tk(blockText[String(kind)] ?? ''), chars: (blockText[String(kind)] ?? '').length, text: blockText[String(kind)] ?? '' }))
        .filter((b) => b.text.trim().length > 0)
      const memoryTokens =
        (admitted.has('identity') ? tk(annotatedIdentity) : 0) +
        (admitted.has('plan') ? tk(planBlock) : 0) +
        (admitted.has('notes') ? tk(notesBlock) : 0) +
        (admitted.has('dossier') ? tk(dossierBlock) : 0) +
        (admitted.has('sharedproxy') ? tk(sharedProxyBlock) : 0) +
        (admitted.has('workspacetree') ? tk(workspaceTreeBlock) : 0) +
        (admitted.has('memorybook') ? tk(memoryBookBlock) : 0) +
        tk(digest) +
        (admitted.has('knowledge') ? tk(knowledgeBlock) : 0) +
        (admitted.has('profile') ? tk(profileBlock) : 0) +
        (admitted.has('experience') ? tk(experienceBlock) : 0) +
        (admitted.has('recipe') ? tk(recipeBlock) : 0) +
        (admitted.has('mcpindex') ? tk(mcpIndexBlock) : 0)
      return {
        systemMessages,
        // The SAME estimator the wire estimate and the calibration use.
        systemTokens: systemMessages.reduce((n, m) => n + estimateMessageTokens(m), 0),
        breakdown: {
          systemPrompt: tk(stable),
          memory: memoryTokens,
          skills: admitted.has('skill') ? tk(skillBlock) : 0
        },
        admittedBlocks: [...admitted].map(String),
        omittedBlocks,
        memoryBlocks
      }
    }

    const memory = this.deps.memory
    const canCompact = !!memory && typeof memory.compactToTokenBudget === 'function'
    let built = build(memory?.digest(memKey) ?? '')

    // ── 3. ONE decision, on the calibrated whole-context axis ──────────────
    // Size the live window. `estimatedTokensFor` is the cheap path; a memory
    // double that predates it is sized from `recall()` with the SAME estimator
    // (reporting 0 would mean the threshold could never be reached).
    const liveHistoryTokens = !canCompact
      ? 0
      : (memory.estimatedTokensFor?.(memKey) ??
        memory.recall(memKey).reduce((total, m) => total + estimateMessageTokens(m), 0))
    const overheadBefore = built.systemTokens + toolReserve
    const contextBefore = Math.round(k * (overheadBefore + liveHistoryTokens))
    // The provider's REAL input from the conversation's last request. It includes
    // one-off payloads (screenshots, full tool results) that the persistent
    // context rightly excludes. That makes it UNSAFE to use as a sole trigger for
    // FOLDING history: the two cases are indistinguishable locally
    //   • the estimate under-counts (wrong tokenizer, mis-measured tools), so the
    //     thread really is at capacity even though the persistent estimate says "fine"
    //   • a transient payload filled the last request, persistent context is healthy
    // Folding in case 2 is exactly the "unnecessary context / unusual compaction"
    // symptom: a one-off spike evicts turns the user never asked to drop.
    // The transient case is already handled losslessly by the mid-run seam
    // (rebuild from durable memory at ~0.95×usable — drops the one-off and keeps
    // full history) and the genuinely-full case is recovered on the real provider
    // rejection (`force = 'context_exhausted'`, carryover halved). So this path
    // keeps its BACKSTOP ROLE — forcing a fold when the thread is actually full —
    // by requiring the persistent estimate to be at the line too, which is the
    // only thing the local estimate can contribute to the discrimination.
    // Without that gate the backstop is a single number with no other constraint,
    // and one one-off payload can wipe the carryover.
    const reportedInput = input.lastInputTokens ?? 0
    const estimateSaysNear = contextBefore >= Math.floor(compactionThreshold * BACKSTOP_ESTIMATE_FRACTION)
    let reason: CompactionReason | undefined
    if (input.force) reason = input.force
    else if (contextBefore >= compactionThreshold) reason = 'threshold'
    else if (estimateSaysNear && reportedInput > 0 && reportedInput >= usableContext) reason = 'overflow'

    // The carryover target, in LOCAL-estimate units (the memory window is sized
    // with the local estimator, so a calibrated target is divided back by k):
    // 10% of usable, or the configured `historyTokenBudget`. A provider overflow
    // halves it — the request that failed proves the estimate is optimistic for
    // this conversation. One target for every surface: voice included.
    const cfgCarryover = this.deps.getHistoryBudgetCap?.() ?? 0
    let targetReal =
      cfgCarryover > 0
        ? Math.min(Math.max(HISTORY_BUDGET_FLOOR, cfgCarryover), compactTriggerFor(contextWindow, overheadBefore, outputReserve))
        : compactTargetFor(contextWindow, overheadBefore, outputReserve)
    if (reason === 'context_exhausted') targetReal = Math.floor(targetReal / 2)
    const historyBudget = Math.max(Math.min(HISTORY_BUDGET_FLOOR, targetReal), Math.floor(targetReal / k))
    // Where the history alone would trip the threshold (for the meter's hover).
    const historyTrigger = Math.max(HISTORY_BUDGET_FLOOR, Math.floor(compactionThreshold / k) - overheadBefore)

    // ── 4. Compact + summarize BEFORE this turn's context is final ─────────
    // The summary is awaited here so the turn that triggered the compaction
    // already carries it (the old detached summary let the agent work on the
    // mechanical digest while the real one landed a turn later). Bounded by
    // COMPACTION_SUMMARY_TIMEOUT_MS; any failure is lossless — the deterministic
    // digest is already folded in and simply stays. Voice defers the summary to
    // the Orchestrator (detached): a spoken reply is judged on latency. A
    // non-privileged WhatsApp turn defers for the same reason — a compacting
    // WhatsApp turn must never stall up to 90s awaiting the in-seam summary
    // while the contact waits (see the `whatsappDeferred` branch below).
    let compaction: AssembledContext['compaction']
    // History size after the seam when a cycle RAN — even one that could not shed
    // anything (every remaining turn is recent and large). That case is exactly
    // what the fresh-session prompt below exists for.
    let attemptedHistory: number | undefined
    if (reason && canCompact) {
      const anchor = reason === 'mid_run' || reason === 'context_exhausted' ? (input.anchor ?? prompt) : undefined
      const result = memory.compactToTokenBudget(memKey, historyBudget, undefined, anchor ? { anchor } : undefined)
      attemptedHistory = result.estimatedTokens
      if (result.compactedMessages > 0) {
        compaction = { ...result, reason }
        const evictedTurns = result.evicted ?? []
        const llmOn = input.llmCompaction !== false && evictedTurns.length > 0
        // DEFERRED SUMMARY — voice AND non-privileged WhatsApp. A spoken reply
        // is judged on latency; a WhatsApp turn is judged the same way by the
        // contact waiting on it. Either way the deterministic digest is applied
        // immediately and the LLM summary runs detached in the Orchestrator,
        // picked up by the next turn via the generation guard (see
        // `reportCompaction`); the turn itself never stalls awaiting it. The
        // owner-privileged wa-master is an owner turn and keeps the awaited
        // in-seam summary.
        const whatsappDeferred = workspace === 'whatsapp' && !ownerPrivileged
        if (llmOn && (voiceTurn || whatsappDeferred)) {
          compaction.summaryDeferred = true
        } else if (llmOn) {
          const outcome = await this.summarizeBounded(
            {
              priorDigest: result.priorDigest ?? '',
              evicted: evictedTurns,
              targetTokens: digestBudget,
              contextWindow,
              ...(input.model ? { model: input.model } : {}),
              ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {})
            },
            input.signal
          )
          if (outcome.ok) {
            if (outcome.usage) compaction.summaryUsage = outcome.usage
            const applied = memory.applyLlmDigest?.(memKey, outcome.summary, result.generation)
            if (applied !== false) {
              compaction.llmSummary = outcome.summary
              if (outcome.model) compaction.llmSummaryModel = outcome.model
            } else {
              compaction.summarySkipReason = 'the conversation changed while the summary was written'
            }
          } else if (input.signal.aborted) {
            // The TURN was cancelled mid-summary — the summary itself did not fail.
            // The fold already happened, so finish the summary detached (the
            // Orchestrator's refinement, generation-guarded) instead of leaving
            // the next turn on the mechanical digest.
            compaction.summaryDeferred = true
          } else {
            compaction.summarySkipReason = outcome.reason
            log.warn('compaction summary did not land — keeping the deterministic digest', { reason: outcome.reason })
          }
        }
        // The digest changed: re-budget and re-compose so THIS turn carries it.
        built = build(memory.digest(memKey))
      }
    }

    // ── 5. The post-compaction baseline ───────────────────────────────────
    const historyTokens = compaction?.estimatedTokens ?? attemptedHistory ?? liveHistoryTokens
    const overheadTokens = built.systemTokens + toolReserve
    const contextAfter = Math.round(k * (overheadTokens + historyTokens))

    // A single-session channel still over the HARD line after a compaction cycle
    // can't shed more by compacting — prompt a fresh session. Measured on the same
    // calibrated whole-context axis as everything else (it used to compare the
    // history alone against 90% of the RAW window). Only when the window is
    // registry-derived AND a cycle actually ran.
    // WHATSAPP IS DELIBERATELY EXCLUDED FROM THIS PROMPT — it is NOT an
    // oversight. WhatsApp has no manual session management by design (the
    // owner asked for none): a contact cannot be asked to "start a fresh
    // session", and the surface must never stall on one. AUTO-COMPACTION IS
    // WHATSAPP'S SESSION MANAGEMENT — the 85%/10% seam folds the thread
    // whenever it fills, and since the deferred-summary change above the
    // compaction itself no longer stalls the turn, so there is no user-visible
    // moment a fresh-session nudge could even attach to. A WhatsApp thread
    // that still sits over the hard line after compacting keeps working on the
    // compacted context (the digest carries it) instead of prompting a reset
    // nobody on that surface can perform. The owner-privileged wa-master is
    // not a single-session channel either — it is an owner turn on the master
    // console, and the owner manages its sessions from there.
    const singleSessionChannel = voiceTurn || workspace === 'telegram'
    const shouldPromptNewSession =
      singleSessionChannel &&
      hasWindow &&
      attemptedHistory !== undefined &&
      contextAfter > usableContext * COMPACT_NEW_SESSION_HARD_RATIO

    return {
      systemMessages: built.systemMessages,
      contextWindow,
      compactionThreshold,
      usableContext,
      historyBudget,
      // The live history AFTER the seam (the pre-seam size on the common turn that
      // does not compact — never 0 for a non-empty window).
      historyTokens,
      historyTrigger,
      ...(compaction ? { compaction } : {}),
      shouldPromptNewSession,
      breakdown: built.breakdown,
      initialContextBudget,
      compactPrompt,
      minimalTools: needsMinimalTools(contextWindow),
      systemTokens: built.systemTokens,
      overheadTokens,
      calibration: k,
      contextBefore,
      contextAfter,
      workingDirectory: cwd || '',
      agentPrivateDir,
      agentSharedDir,
      admittedBlocks: built.admittedBlocks,
      omittedBlocks: built.omittedBlocks,
      memoryBlocks: built.memoryBlocks
    }
  }

  /** The LLM summary, bounded by {@link COMPACTION_SUMMARY_TIMEOUT_MS} and the turn's signal. */
  private async summarizeBounded(
    args: Parameters<typeof summarizeForCompaction>[1],
    signal: AbortSignal
  ): Promise<Awaited<ReturnType<typeof summarizeForCompaction>>> {
    const ctl = new AbortController()
    const onAbort = (): void => ctl.abort()
    if (signal.aborted) ctl.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => ctl.abort(), COMPACTION_SUMMARY_TIMEOUT_MS)
    try {
      const outcome = await summarizeForCompaction(this.provider, args, ctl.signal)
      if (!outcome.ok && ctl.signal.aborted && !signal.aborted) {
        return { ok: false, reason: `the summary did not finish within ${Math.round(COMPACTION_SUMMARY_TIMEOUT_MS / 1000)}s` }
      }
      return outcome
    } catch (err) {
      return { ok: false, reason: `the summary crashed: ${err instanceof Error ? err.message : String(err)}` }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }
}

