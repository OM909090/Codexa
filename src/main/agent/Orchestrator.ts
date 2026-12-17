import { isMasterConversation } from '@shared/waMaster'
import { MAX_TOOL_CALLS_PER_TURN, MAX_TOOL_INPUT_BYTES, COMPACTION_NOTICE_PREFIX, isHardIsolatedWorkspace, sessionIdForScopeKey, type AgentEvent, type ChatMediaItem, type ChatMessage, type CompactionReport, type ContextState, type ToolResultPayload, type WorkspaceId } from '@shared/types'
import { MAX_CHAT_MEDIA_PER_MESSAGE } from '@shared/attachmentLimits'
import { TEAM_NOTE_SOURCE } from '@shared/team'
import type { EpisodeOutcome, ToolApprovalRequest } from '@shared/ipc'
import { createLogger, logEvent } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { errorMessage } from '@shared/utils'
import { redactSecretsInText } from '../security/EnvScrubber'
import { reportError } from '../core/ErrorReporter'
import { invalidateFileReadCache } from './tools/builtin/FileTools'
import {
  ARTIFACT_TOOL,
  artifactStreamAdvance,
  newArtifactStreamState,
  reconcileArtifactStream,
  type ArtifactStreamState
} from './artifactStream'
import type {
  EpisodeDraft,
  IApprovalService,
  IEmbeddingService,
  IEpisodeService,
  IEventBus,
  IIdentityService,
  IKnowledgeService,
  ILiveRunHooks,
  ITeamRunHooks,
  IMemoryService,
  IOrchestrator,
  IProviderService,
  IResourceLeases,
  IToolRegistry,
  IWorkingMemoryService,
  ContextStatePersistence,
  LiveRunRef,
  MessageRef,
  ProviderCallOptions,
  ProviderErrorKind,
  RunOptions,
  ToolResult
} from '../contracts'
import { isLiveOnlyTool } from '../live/policy'
import { resourceLabel } from '../live/ResourceBroker'
import { relationshipsPreserved } from '../state/ownership'
import { currentCorrelation, currentWorktreeRoot, pinnedProjectRoot } from '../core/correlation'
import { ContextAssembler } from './context'
import type { AssembledContext } from './context/ContextAssembler'
import { ContextLedger } from './context/contextLedger'
import { CONTEXT_NOTE_RESERVE_TOKENS, renderContextAwareness } from './context/contextAwareness'
import { digestBudgetFor, needsCompactPrompt, needsMinimalTools } from './context/volatileBudget'
import { isTrivialTurn, CORE_TOOL_NAMES } from './context/triviality'
import { summarizeForCompaction } from './context/compactionSummarizer'
import { isImageContentRejection, isPermanentProviderError } from '../provider/wire'
import { captureWireBody } from '../provider/capture'
import { estimateMessageTokens, estimateToolTokens } from '../provider/TokenService'
import { warmModelWithin } from '../provider/warmWithin'
import { sameModelId } from '../provider/modelRegistry'
import { LoopDetector, loopRefusalText, type LoopVerdict } from './loopDetector'
import {
  attachLegacyContextFields,
  buildToolExecutionContext,
  evaluateToolDispatchPolicy
} from './toolDispatchHelpers'
import { TOOL_OUTPUT_CEILING_CHARS } from './tools/ToolRegistry'
import { BATCH_READS, CODE_BATCH, batchDefinition, codeModeVisible, runCodeBatch } from './codeMode'
import {
  dedupKeyFor,
  dedupMarker,
  isDedupCacheable,
  isDedupEligible,
  stableFingerprint,
  stripDedupMarker,
  ToolResultDedupCache
} from './toolResultCache'
import { dispatchDecision } from './capabilities/whatsappDispatch'
import {
  LOAD_TOOLS_NAME,
  LAZY_GROUPS,
  MINIMAL_TOOL_NAMES,
  ENGINE_MCP_SERVERS,
  groupsPresent,
  loadToolsDefinitionFor,
  collectMcpSelectors,
  mcpSelectorOf,
  mcpSingleToolOf,
  mcpToolLocalName,
  normalizeGroups,
  toolGroupOf,
  type LazyGroupId
} from './tools/toolGroups'
import { MCP_DOMAIN_PARTITION_THRESHOLD } from './mcp/McpService'
import { mcpToolEntriesFromDefs, renderMcpToolIndex } from './mcp/mcpToolIndex'

/** Shared empty group set = CORE-tools-only baseline for a conversation
 *  that has not activated any lazy group yet. Typed turns AND team members
 *  both start here; a member widens only through `load_tools`, exactly like
 *  a typed turn. (Distinct from `undefined`, which means "no gating / full
 *  catalog" and is now reserved for catalog enumeration and tests — no
 *  production run ever receives it. See {@link Orchestrator.activeGroupsFor}.) */
const NO_TOOL_GROUPS: ReadonlySet<string> = new Set<string>()

/**
 * Lazy groups the live MAIN assistant starts with.
 *
 * The main is a fixed-allowlist role (`MAIN_DIRECT_TOOLS` in
 * `live/policy.ts`, enforced by the tool gate at offer AND execution time):
 * quick lookups, the task controls, launching an app, and setting a reminder.
 * Every one of those tools is CORE — `toolGroupOf` returns null for it —
 * EXCEPT `schedule_wake`, which lives in the `extras` group. Without
 * `extras` in this set, `listFor` would silently drop the main's only
 * reminder tool from its catalog.
 *
 * Deliberately NOT the voice defaults (`browser` + `computer`): the main
 * never drives the browser or desktop itself — policy forbids it, and the
 * gate refuses those tools even if a group were activated — it delegates
 * that work to background tasks. Seeding those groups would only advertise
 * tools the gate then hides. `load_tools` is likewise NOT offered to the
 * main (the gate refuses it; see `toolGateFor`): every tool outside its
 * allowlist is refused at execution, so a load could only ever re-add
 * `schedule_wake` while telling the model it had gained tools it cannot
 * call. Its expansion path is `delegate_task`, not `load_tools`.
 */
const LIVE_MAIN_GROUPS: ReadonlySet<string> = new Set<string>(['extras'])

/**
 * Lazy groups a team member starts with: none — CORE-only, the same
 * baseline as a typed turn. A member widens only through `load_tools`
 * (per-member state, keyed by its own memKey), exactly like a typed turn.
 * Named separately from {@link NO_TOOL_GROUPS} so the member start state is
 * an explicit decision at the launch site, not an accident of a missing map
 * entry — and so a test can pin it without depending on map internals.
 */
const MEMBER_INITIAL_GROUPS: ReadonlySet<string> = NO_TOOL_GROUPS

/** Maximum retries per step if a provider gateway substitutes a different model than requested. */
const MAX_MODEL_SWAP_RETRIES = 2

/**
 * Lazy groups a VOICE / island turn starts with.
 *
 * Voice used to pass `undefined` here, which means "no gating at all" — so the
 * two most latency-sensitive surfaces in the app shipped the FULL ~17.7k-token
 * tool catalog on every step, including the video tools,
 * none of which a spoken turn can use. Their own system prompts are only ~1k
 * tokens, so the schemas were ~94% of the fixed overhead.
 *
 * Seeding the browser group preserves part of what voice is FOR (driving things
 * hands-free) without a `load_tools` round-trip on the common path, and still
 * lets the agent activate anything else on demand — the union is taken in
 * {@link Orchestrator.activeGroupsFor}, so a group loaded mid-conversation
 * persists exactly as it does for typed turns.
 */
const VOICE_DEFAULT_GROUPS: ReadonlySet<string> = new Set<string>(['browser', 'computer'])

/**
 * Tool steps the live MAIN assistant may take in one spoken turn before it is
 * reminded that real work belongs in a background task. The owner is waiting on
 * the reply; three quick lookups is a lot of silence already.
 */
const MAIN_TOOL_STEP_NUDGE = 3

/** Provider options for every model call of a live WORKER run: background
 *  patience (see ProviderCallOptions.patience). Main and typed runs send none. */
const WORKER_CALL_OPTIONS: ProviderCallOptions = Object.freeze({ patience: 'background' })

/**
 * How many consecutive runs a lazy tool group may go UNUSED before it is
 * unloaded from a conversation.
 *
 * Lazy loading only bounds context if groups can also be UNLOADED. Activation
 * was permanent for the life of a conversation, which is fine for a short-lived
 * chat but wrong for a LONG-LIVED one: telegram/whatsapp run a single continuing
 * conversation, so one `load_tools(['browser'])` to do some research meant every
 * later message in that channel — forever — re-sent the browser schemas it never
 * touched again. Groups accumulated until the "lean" catalog was effectively the
 * full one (the observed ~13k tool overhead on telegram).
 *
 * 3 runs is deliberately forgiving for GENERAL lazy groups: a group stays warm
 * across a follow-up or two ("now try the other page"), so the common multi-turn
 * flow never pays a re-`load_tools` round-trip, while a group used once and
 * abandoned decays. Re-activation is always one cheap `load_tools` call away, so
 * the cost of expiring too eagerly is bounded and self-correcting.
 *
 * MCP capabilities (`mcp` blanket + `mcp:<server>[:<domain>]` selectors) expire
 * on a SHORTER clock, TOOL_GROUP_IDLE_RUNS_MCP (1). MCP schemas dominate the
 * on-the-wire tool catalog — wire traces show 300+ tools with ~260 of them MCP —
 * so keeping "enabled once and never touched again" on the forgiving general
 * clock made the context window bleed tokens on every step. One idle run of
 * non-MCP-use now drops MCP selectors; the agent re-activates on the next turn
 * when it actually needs the tool. Explicit-selector MCP loads (the big
 * REA/IDA/agent-device catalogs and the twelve `ws-*` splits) are exactly the
 * ones that survive the `load_tools` round-trip; a run that never references
 * them will not re-send their schemas next step.
 */
const TOOL_GROUP_IDLE_RUNS = 3

/**
 * Which source a tool belongs to — the unit the per-source overhead breakdown
 * uses (see the context meter and `context_breakdown.toolSources`).
 * `mcp:<server>` for `mcp__<server>__<tool>` (the unit the on-the-wire floods
 * come from); otherwise the lazy group the tool lives in, or `core` when the
 * tool is always offered. This lets the owner see — in the popover, or via
 * WhatsApp/Telegram `/context` — exactly which group ("computer", "browser",
 * "documents") or MCP server owns the tokens, not just a single aggregate
 * `tools` figure.
 */
export function toolSourceOf(name: string): string {
  const m = /^mcp__([^_](?:[^_]|_(?!_))*)__/.exec(name)
  if (m) return `mcp:${m[1]}`
  const group = toolGroupOf(name)
  return group ?? 'core'
}

// The pure system-prompt composer now lives in the context engine
// (src/main/agent/context/). Re-exported here so existing importers and tests
// keep importing it from the Orchestrator module.
export { composeSystemPrompt } from './context'
export type { ComposeSystemPromptInput } from './context'

const log = createLogger('orchestrator')

/**
 * Default hard runaway safeguard, NOT a task budget. Long-horizon, multi-file
 * work routinely needs far more than a couple dozen tool steps. The loop runs
 * until the model itself decides it's finished (a turn with no tool calls);
 * this ceiling only exists to stop a truly stuck/looping run from burning
 * tokens forever. Reaching it is an abnormal outcome, not a normal one. The
 * effective value is CONFIGURABLE via `limits.maxSteps`.
 */
const DEFAULT_MAX_STEPS = 500

/** Maximum cumulative token spend before the run is force-stopped. */
const DEFAULT_MAX_TOKENS = 2_000_000

/**
 * Default ceiling for the SESSION token budget (`limits.sessionTokenBudget`):
 * 10× the per-run fallback ceiling above. A long session of many normal turns
 * fits (a normal turn spends far less than the per-run ceiling, which is a
 * runaway guard, not a work budget) while a session that keeps burning still
 * stops. 0 in settings = unlimited.
 */
const DEFAULT_SESSION_TOKEN_BUDGET = 20_000_000

/** Tool-input keys that name a filesystem path, harvested into the episode's
 *  `filesTouched` trail. Covers the built-in file/search/shell tools' schemas. */
const PATH_ARG_KEYS = ['path', 'file', 'filePath', 'filename', 'source', 'src', 'destination', 'dest', 'dir', 'directory', 'paths', 'files']

type DoneReason = Extract<AgentEvent, { type: 'done' }>['reason']

/**
 * Map an emitted `done` reason down to the narrow {@link EpisodeOutcome} that is
 * recorded for an episode. Every extended abnormal-stop reason collapses to
 * `'error'` while the four legacy reasons pass through unchanged:
 *   context_exhausted / rate_limited / tool_failure / model_error / crashed -> 'error'
 *   end_turn / max_steps / cancelled / error -> unchanged.
 */
function toEpisodeOutcome(reason: DoneReason): EpisodeOutcome {
  switch (reason) {
    case 'end_turn':
    case 'max_steps':
    case 'cancelled':
    case 'error':
      return reason
    case 'context_exhausted':
    case 'rate_limited':
    case 'tool_failure':
    case 'model_error':
    case 'crashed':
      return 'error'
    default: {
      // Exhaustiveness guard: adding a `done` reason without mapping it here is
      // a compile error. Any unknown reason still degrades to 'error'.
      const _exhaustive: never = reason
      void _exhaustive
      return 'error'
    }
  }
}

/**
 * Classify a provider stream `error` message into a terminal stop reason:
 *   • HTTP 429 / rate-limit / quota                → `rate_limited` (recoverable);
 *   • a PERMANENT client error (4xx other than 408/425/429) OR a gateway
 *     COOLDOWN replay ("reset after Nm" / REQUEST_BODY_INVALID / "improperly
 *     formed request") → `error` — NOT recoverable, because auto-resuming just
 *     re-sends the same rejected request and can EXTEND the cooldown (this is
 *     the loop that made one bad image knock out every workspace for ~2 min);
 *   • anything else (5xx, overloaded, network blip) → `model_error` (recoverable).
 */
export function classifyProviderError(message?: string, kind?: ProviderErrorKind): DoneReason {
  // Prefer the TYPED kind decided at the provider source (from the real HTTP
  // status) over substring-matching the prose — the latter is brittle across
  // providers/proxies/locales. Only the UNAMBIGUOUS kinds are mapped here;
  // `context_overflow` and `unknown` deliberately fall through to the existing
  // message logic so those paths behave exactly as before.
  switch (kind) {
    case 'rate_limit':
      return 'rate_limited'
    // The request exceeded the model window. Not recoverable AS-IS — but it is
    // exactly what compaction is for, so it maps to the recoverable
    // `context_exhausted`, whose auto-resume compacts (fold + summary + fresh
    // prompt) and rebuilds a smaller request. It used to fall through to the
    // message logic, which read the 400 as permanent and ended the task.
    case 'context_overflow':
      return 'context_exhausted'
    case 'auth':
    case 'permanent':
    case 'cooldown':
    case 'image_rejected':
    case 'model_mismatch':
    // No local slot: resuming would only queue again behind the same work.
    case 'busy':
      return 'error'
    case 'overloaded':
    case 'network':
      return 'model_error'
    default:
      break
  }
  if (isRateLimitError(message)) return 'rate_limited'
  if (isPermanentProviderError(message)) return 'error'
  // An image-CONTENT rejection often arrives mid-stream as a status-less error
  // (no "failed: 400" prefix), so isPermanentProviderError can't see it. Re-
  // sending the SAME image just reproduces the identical error, so treat it as
  // TERMINAL rather than a resumable model error. This is what stops the "same
  // image error repeated / images auto-retried" loop for a vision-capable model
  // that rejected a specific attachment (e.g. too many/too large images).
  if (isImageContentRejection(message)) return 'error'
  return 'model_error'
}

/** True when a provider error message reads like a rate-limit / quota rejection. */
function isRateLimitError(message?: string): boolean {
  if (!message) return false
  const m = message.toLowerCase()
  return (
    m.includes('429') ||
    m.includes('rate limit') ||
    m.includes('rate-limit') ||
    m.includes('ratelimit') ||
    m.includes('too many requests') ||
    m.includes('quota')
  )
}

/**
 * Fraction of the usable capacity the IN-FLIGHT request may reach before the run
 * rebuilds it from durable memory (see the mid-run check in the ReAct loop). The
 * persistent context can be well under the compaction threshold while a run's
 * live request carries full tool outputs and screenshots; past this point the
 * next step would not fit, and rebuilding drops only those one-off payloads.
 */
const TRANSIENT_REBUILD_RATIO = 0.95

/** Default cap on automatic resume attempts after a recoverable abnormal stop.
 *  Overridable via `getLimits().autoResumeMax`. Bounded so a persistently-
 *  failing task fails fast instead of resuming forever. */
const DEFAULT_AUTO_RESUME = 2

/**
 * How many times a single STALLED turn — one that called no tool AND produced
 * no visible text — is re-requested IN PLACE before the run gives up on it.
 *
 * This is the guard for an intermittent EMPTY completion, the most common cause
 * of a long agentic run "auto-stopping mid-work": the provider/proxy sometimes
 * returns a turn with no tool_calls, no text, and sometimes no usage at all (an
 * upstream drop, or a thinking model that emitted only a thinking block). The
 * loop USED to treat any no-tool turn after step 0 as a clean `end_turn`, so a
 * single dropped reply silently ended the task. Because these empties are
 * transient — interleaved with many successful multi-tool turns — re-requesting
 * the same step a few times (with a short backoff) clears the blip and the agent
 * keeps going. Reset on every productive turn, so this bounds only a CONSECUTIVE
 * empty streak; a persistent empty still stops with a clear error rather than
 * looping forever.
 */
const MAX_EMPTY_TURN_RETRIES = 5

/** Backoff between in-place empty-turn retries. Short: an empty completion comes
 *  back almost instantly (nothing was generated), so this only spaces the
 *  retries enough not to hammer a hiccuping proxy — the real request latency
 *  does the rest. */
const EMPTY_TURN_RETRY_BACKOFF_MS = 400

/** Backoff before an automatic resume attempt. Deliberately short: the provider
 *  layer already applies its own multi-second retry ladder for transient
 *  failures, so this is only a brief secondary pause before re-entering the
 *  ReAct loop (keeps recovery responsive and tests fast). */
const AUTO_RESUME_BACKOFF_MS = 750

/**
 * Whether a terminal stop reason is a RECOVERABLE abnormal stop worth an
 * automatic resume: a transient rate limit, a model error, an unexpected crash,
 * or context exhaustion. Normal completions (`end_turn`), a user cancel
 * (`cancelled`), and the runaway `max_steps` guard are NOT resumed.
 */
function isRecoverableAbnormalStop(reason: DoneReason): boolean {
  return (
    reason === 'rate_limited' ||
    reason === 'model_error' ||
    reason === 'crashed' ||
    reason === 'context_exhausted'
  )
}

/** Human-readable label for a stop reason, used in resume / give-up notices. */
function humanReason(reason: DoneReason): string {
  switch (reason) {
    case 'rate_limited': return 'a rate limit'
    case 'model_error': return 'a model error'
    case 'crashed': return 'an unexpected error'
    case 'context_exhausted': return 'context exhaustion'
    default: return reason
  }
}

/** Sleep for `ms`, resolving false if the signal aborts, so an auto-resume
 *  backoff bails immediately when the user cancels. */
function orchestratorSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface TurnCatalog {
  revision?: number
  offered: ReadonlySet<string>
  batchOffered: boolean
  codeMode: boolean
}

interface PendingToolCall {
  id: string
  name: string
  inputJson: string
  bytes: number
}

/**
 * Runaway token-budget tracker. Accumulates FRESH input (cache reads are
 * EXCLUDED at the charge site in the ReAct loop) + output across a task turn and
 * reports when the ceiling is exceeded. Counting cache reads here would trip the
 * ceiling ~10x early on a long, cache-heavy thread that re-sends the same cached
 * prefix on every step — those tokens cost a fraction of fresh input.
 */
class TokenBudget {
  private inputTokens = 0
  private outputTokens = 0
  private readonly max: number

  constructor(max: number) {
    this.max = max
  }

  add(input: number, output: number): void {
    this.inputTokens += input
    this.outputTokens += output
  }

  get total(): number {
    return this.inputTokens + this.outputTokens
  }

  get exceeded(): boolean {
    // Infinite ceiling (max === Infinity) is never exceeded: 0 means unlimited.
    return this.total > this.max
  }

  get summary(): string {
    const max = Number.isFinite(this.max) ? String(this.max) : 'unlimited'
    return `input=${this.inputTokens} output=${this.outputTokens} total=${this.total} max=${max}`
  }
}

/**
 * Optional capability some registries expose to report tool destructiveness.
 * `IToolRegistry` does not include it, so the orchestrator probes for it
 * structurally and falls back to treating tools as non-destructive.
 */
interface DestructiveAware {
  /** `input` is optional: pass it so a tool whose danger depends on its
   *  arguments (e.g. a write-granted helper agent) is
   *  classified correctly. */
  isDestructive(name: string, input?: Record<string, unknown>): boolean
  /** Optional per-input approval reason. */
  approvalReason?(name: string, input: Record<string, unknown>): string | undefined
}

function isDestructiveAware(reg: unknown): reg is DestructiveAware {
  return (
    typeof reg === 'object' &&
    reg !== null &&
    typeof (reg as { isDestructive?: unknown }).isDestructive === 'function'
  )
}

/** Registries may expose `isParallelSafe(name)` so the orchestrator can batch
 *  pure reads concurrently. Probed structurally (not in IToolRegistry). */
interface ParallelSafeAware {
  isParallelSafe(name: string): boolean
}
function isParallelSafeAware(reg: unknown): reg is ParallelSafeAware {
  return (
    typeof reg === 'object' &&
    reg !== null &&
    typeof (reg as { isParallelSafe?: unknown }).isParallelSafe === 'function'
  )
}

/**
 * The newest image-bearing tool result for one conversation scope, kept IN
 * MEMORY ONLY so a conversation REBUILD doesn't blind a vision model.
 *
 * WHY THIS EXISTS: `compactToolResults` deliberately drops images from the copy
 * written to durable memory + the transcript (a full-screen PNG is megabytes and
 * goes stale immediately). But `rebuildMessages()` reconstructs the request FROM
 * that memory — so every rebuild (a context-exhaustion auto-resume, or a fresh
 * task continuing an existing scope) produced a history that SAYS "Screen
 * captured (1920x1080)" while carrying no image at all. The model then insists it
 * cannot see, captures again, and loops. Verified by building the real provider
 * body: live path → image present; replayed path → zero image parts.
 *
 * Only the LATEST frame per scope is retained, which is always within what the
 * wire sends (`pruneOldImages` keeps the 3 most recent image-bearing turns), so
 * this adds no context cost and is bounded by construction.
 */
interface RetainedFrame {
  toolUseId: string
  images: string[]
}

/** Max conversation scopes retaining a frame (bounds a long-lived process). */
const MAX_RETAINED_FRAME_SCOPES = 32

/**
 * Re-attach a retained frame to a replayed history: find the tool result whose
 * `toolUseId` matches and restore its images. Returns a shallow-cloned history
 * (durable memory is never mutated) and leaves it untouched when the frame's
 * tool result is no longer present — a compaction that dropped that turn should
 * not resurrect a dangling image.
 */
function reattachRetainedFrame(history: ChatMessage[], frame: RetainedFrame | undefined): ChatMessage[] {
  if (!frame || frame.images.length === 0) return history
  let attached = false
  const out = history.map((m) => {
    if (attached || !m.toolResults?.length) return m
    if (!m.toolResults.some((r) => r.toolUseId === frame.toolUseId)) return m
    attached = true
    return {
      ...m,
      toolResults: m.toolResults.map((r) =>
        r.toolUseId === frame.toolUseId ? { ...r, images: frame.images } : r
      )
    }
  })
  return attached ? out : history
}

/** Max characters of a single tool result folded into the LIVE model context
 *  (the compact persisted copy is capped separately). Raised 100k → 400k for
 *  Strategy-1: the live turn must see the tool's FULL output — a web search, a
 *  file read, an accessibility tree — because truncating it here drops tokens
 *  the very turn that needs them, and the model then re-runs the same tool or
 *  hallucinates the missing part. The wire's fitToContext + the 85% compaction
 *  seam remain the real budget enforcers; this is only a pathological backstop
 *  (multi-megabyte dumps), not a context knob. */
const MAX_LIVE_RESULT_CHARS = 400_000
function capLiveResult(text: string): string {
  if (!text || text.length <= MAX_LIVE_RESULT_CHARS) return text
  return (
    text.slice(0, MAX_LIVE_RESULT_CHARS) +
    `\n… [truncated ${text.length - MAX_LIVE_RESULT_CHARS} chars to bound context — re-read a specific file/range for more]`
  )
}

/**
 * Streaming ReAct loop orchestrator.
 *
 * Each `run` drives a reason->act loop (bounded only by a configurable runaway
 * ceiling, `limits.maxSteps`) against the provider: stream assistant text
 * (forwarded as `text_delta`), collect any tool calls, optionally gate
 * destructive tools through the approval service, execute them via the tool
 * registry, feed results back into the conversation, and repeat until the model
 * stops without requesting tools, the step budget is exhausted, or the task is
 * cancelled. All progress is published on the event bus as `AgentEvent`s.
 *
 * Context assembly (system prompt, volatile memory blocks, budgeting, and the
 * per-turn compaction seam) is delegated to {@link ContextAssembler}; this class
 * is mostly the loop.
 */
/**
 * The loop-detector kind for a structured tool failure code.
 *
 * Only the codes where repeating the SAME call cannot succeed are mapped.
 * Everything else returns undefined — the model may legitimately retry.
 */
function loopKindOf(
  code: string | undefined
): 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer' | undefined {
  switch (code) {
    case 'STALE_REVISION':
      return 'stale_revision'
    case 'FILE_SCOPE_VIOLATION':
      return 'scope_violation'
    default:
      return undefined
  }
}

/** Every loop-detector kind — a success on a target clears all of them. */
const LOOP_KINDS = ['patch_rejected', 'stale_revision', 'scope_violation', 'merge_conflict', 'reverted_peer'] as const

/**
 * The file a tool call targeted — the thing the loop detector counts per.
 *
 * The file tools name their target in `path`; the batch tool uses `paths`.
 * A call with no target falls back to the tool name, so the fingerprint still
 * distinguishes one tool from another.
 */
function loopTargetOf(toolName: string, input: Record<string, unknown>): string | undefined {
  if (typeof input.path === 'string' && input.path) return input.path
  if (Array.isArray(input.paths)) {
    const first = input.paths.find((p) => typeof p === 'string')
    if (typeof first === 'string' && first) return first
  }
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'edit_many') return undefined
  return toolName
}

// `stableFingerprint` (the canonical fingerprint of a tool call's arguments)
// lives in `./toolResultCache` now: the loop detector's `noteLoopAttempt`
// and the per-run dedup cache both key off it, so a dedup key and a loop
// fingerprint are the same string for the same call. Imported above.

export class Orchestrator implements IOrchestrator {
  /** Context engine: system-prompt assembly + volatile-block budgeting + the
   *  per-turn compaction seam. Built in the constructor from the injected
   *  services (the constructor signature the composition root wires is unchanged). */
  private readonly context: ContextAssembler
  /**
   * Newest image-bearing tool result per conversation scope — IN MEMORY ONLY,
   * never persisted. Bridges the gap between the deliberately image-free durable
   * history and a vision model's need to actually SEE the frame it just captured
   * after a conversation rebuild. See {@link RetainedFrame}.
   */
  private readonly retainedFrames = new Map<string, RetainedFrame>()
  /**
   * Per-run dedup cache for identical pure reads (audit R2): taskId →
   * fingerprint → the first execution's result. Cleared when the run finishes
   * (see {@link finish}) and invalidated after a successful mutation in the
   * run (see `handleToolCall`). The key is the loop detector's
   * `stableFingerprint`, so a dedup key and a loop fingerprint agree about
   * whether two calls are "the same call".
   */
  private readonly toolResultCache = new ToolResultDedupCache()
  /**
   * How many media items each running task has posted into the conversation —
   * the per-message cap (see {@link acceptPostedMedia}). Cleared when the task
   * ends, so the map cannot grow with every run.
   */
  private readonly mediaPostedByTask = new Map<string, number>()

  /**
   * Lazy tool-group activation per conversation scope (memKey). Absent/empty ⇒
   * only CORE tools are offered each step; the agent activates a heavy group
   * (one of LAZY_GROUPS) on demand with the `load_tools` meta-tool, which the run
   * loop intercepts to update this set. A group stays active while it is used and
   * ages out after {@link TOOL_GROUP_IDLE_RUNS} idle runs (see beginToolRun).
   * This is the lever that took the per-turn tool schema from ~22k
   * tokens (full catalog every step) down to the small core set.
   */
  private readonly toolGroups = new Map<string, Map<string, number>>()

  /**
   * Per-conversation run counter, used to AGE OUT tool groups (see
   * {@link TOOL_GROUP_IDLE_RUNS}). Incremented once per {@link run}, not per
   * ReAct step, so a group activated mid-task stays available for the rest of
   * that task.
   */
  private readonly toolRuns = new Map<string, number>()

  /**
   * The provider's REAL input-token count of the most recent REQUEST per
   * conversation scope (memKey). Threaded into {@link ContextAssembler.assemble}
   * as the overflow BACKSTOP only — it includes one-off payloads the persistent
   * context rightly excludes. The ledger below also records it (persisted), so
   * this map is just the hot copy for the current process.
   */
  private readonly lastInputByKey = new Map<string, number>()

  /**
   * The live-context ledger (see `context/contextLedger.ts`): per-scope
   * calibration of the local estimate against real provider usage, the latest
   * reading, peak and compaction count. It is the single source for the meter,
   * the compaction trigger and the post-compaction baseline, and it persists
   * through {@link ContextStatePersistence} so a restored session shows the
   * reading it last had.
   */
  private readonly ledger: ContextLedger

  /**
   * taskId → the SESSION the run belongs to, for the duration of that run.
   *
   * Every event this orchestrator emits is stamped from here (see {@link emit})
   * so a consumer showing ONE session's transcript can drop the events belonging
   * to another. Registered at the top of {@link run} (before the first emit) and
   * released in {@link finish}.
   *
   * Session-scoped conversation keys AND the permanent voice conversation get an
   * entry (via {@link sessionIdForScopeKey} — the voice scope names its fixed
   * session rather than parsing one); the bare/channel keys stay unstamped, so
   * this stays empty on the single-session surfaces and their events keep
   * flowing unstamped.
   */
  private readonly sessionByTask = new Map<string, string>()

  /**
   * The live runtime (voice main assistant + delegated background tasks), when
   * attached. A run with `opts.live` set is composed, gated and steered through
   * it; every other run ignores it.
   */
  private liveHooks?: ILiveRunHooks

  /**
   * Leases on the process-wide engines (browser, desktop driver, video studio)
   * and MCP servers. EVERY run goes through it — a typed turn and a background
   * task must not drive the same browser at once — so it is separate from the
   * live hooks. Absent ⇒ no leasing (tests, lightweight wiring).
   */
  private leases?: IResourceLeases

  constructor(
    private readonly provider: IProviderService,
    private readonly tools: IToolRegistry,
    private readonly bus: IEventBus,
    private readonly approval?: IApprovalService,
    private readonly memory?: IMemoryService,
    private readonly identity?: IIdentityService,
    /**
     * Live EFFECTIVE root for a workspace — the same resolver the tools use
     * (resolveWorkspaceRoot), so the prompt's working directory matches real
     * relative-path resolution. Called with the turn's workspace.
     */
    private readonly getCwd?: (workspace?: WorkspaceId) => string | undefined,
    /** Cross-session knowledge graph — pins a durable-recall block into the
     *  system prompt right after the identity block. Optional (no-op when the
     *  graph is disabled / no database). */
    private readonly knowledge?: IKnowledgeService,
    /** Episodic/procedural memory — pins a "past experience" block right after
     *  the knowledge block and records each finished task as an episode.
     *  Optional (no-op when disabled / no database). */
    private readonly episodes?: IEpisodeService,
    /** Persists each remembered turn (assistant tool_use turn + compact
     *  tool_result turn) to the active session's transcript WITH its tool trail,
     *  so the agent's actions/results survive a restart. Optional.
     *  `source` tags the turn's origin (e.g. `team-note` for a subagent report
     *  that joined this run) so the transcript shows what it really is. */
    private readonly persistTurn?: (taskId: string, message: ChatMessage, source?: string) => MessageRef | undefined | void,
    /** Installed marketplace skills' combined playbook for a workspace, pinned
     *  into the system prompt. Optional (no-op when the marketplace is empty). */
    private readonly getSkillContext?: (workspace: WorkspaceId, prompt: string) => string,
    /** Live operational limits (runaway ceiling, auto-resume cap, …) from
     *  settings. Optional — falls back to the built-in defaults when absent. */
    private readonly getLimits?: () => {
      maxSteps: number
      autoResumeMax?: number
      /** Per-block memory budgets — read to size the volatile ceiling so it
       *  never clips configured recall. Present on the real OperationalLimits. */
      memoryDigestTokenBudget?: number
      knowledgeContextTokenBudget?: number
      experienceTokenBudget?: number
      /** Absolute cap (tokens) on the per-turn verbatim history re-sent each
       *  step — the dominant token drain. 0/absent ⇒ built-in ceiling. */
      historyTokenBudget?: number
      /** Runaway ceiling (tokens) for one task turn, counting FRESH
       *  (non-cache-read) input + output. 0/absent ⇒ built-in default. */
      taskTokenBudget?: number
      /** Cumulative ceiling (tokens) for ONE SESSION across all its runs,
       *  same fresh-input + output accounting. 0/absent ⇒ built-in default. */
      sessionTokenBudget?: number
      /** Write the post-compaction carryover with the LLM instead of the
       *  deterministic digest. Absent ⇒ enabled (the default). */
      llmCompaction?: boolean
    },
    /** Tier-1 working memory — supplies the agent's current-plan block, pinned
     *  right after identity. Optional (no-op when disabled / no database). */
    private readonly workingMemory?: IWorkingMemoryService,
    /** Tier-4 procedural memory — supplies the "saved procedures you can run"
     *  discovery block for owner workspaces. Optional. */
    private readonly getRecipeContext?: (workspace: WorkspaceId) => string,
    /** Tier-2 long-term memory — supplies the "how you work" profile block
     *  (frequent commands + coding style) for owner workspaces. Optional. */
    private readonly getProfileContext?: (workspace: WorkspaceId) => string,
    /** Fully-offline LOCAL semantic recall. When enabled + a model is loaded,
     *  the assembler embeds the query so knowledge recall blends a semantic
     *  score. Optional — absent/inert ⇒ pure lexical recall. */
    private readonly embeddings?: IEmbeddingService,
    /** Whether a workspace currently has Full Access (owner-driven, unrestricted
     *  mode). When true, the loop guard NEVER hard-blocks a repeated tool call —
     *  the owner is in control, so nothing is off-limits (it's still logged for
     *  observability). Optional — absent ⇒ the guard behaves normally. */
    private readonly isFullAccess?: (workspace: WorkspaceId) => boolean,
    /** Durable home of the live-context ledger + compaction watermark (the
     *  `context_state` table). Optional — absent ⇒ the ledger is in-memory only. */
    contextStore?: ContextStatePersistence | null,
    /**
     * Max media items one turn may carry. A RUNAWAY GUARD, not a design limit:
     * the agent is free to show as many pictures as the answer needs. Optional —
     * absent ⇒ the shared default.
     */
    private readonly maxMediaPerMessage?: number,
    /**
     * Code Mode toggle (persisted `settings.code.codeMode`), read live per
     * run so flipping it takes effect on the NEXT run without a restart.
     * Optional — absent ⇒ Code Mode is off unless a run passes
     * `RunOptions.codeMode` explicitly. The run still gates it to the `code`
     * workspace, typed (non-live, non-team) runs only.
     */
    private readonly getCodeMode?: () => boolean,
    /**
     * Pre-cap MCP offered counts for Code Mode's index (see
     * `McpService.offeredToolCounts`), read live per render so a capped
     * server's header can say "first 100 of 207 offered". Optional —
     * absent ⇒ the index lists registered counts only (the pre-fix
     * behaviour). Resolved lazily through the backend container because
     * McpService is registered after this Orchestrator is constructed.
     */
    private readonly getMcpOfferedCounts?: () => Record<string, number>
  ) {
    this.ledger = new ContextLedger(contextStore ?? null)
    this.context = new ContextAssembler(this.provider, {
      memory: this.memory,
      workingMemory: this.workingMemory,
      identity: this.identity,
      knowledge: this.knowledge,
      episodes: this.episodes,
      embeddings: this.embeddings,
      getCwd: this.getCwd,
      getWorkspaceTree: (cwd, opts) => this.workspaceTreeProvider?.(cwd, opts) ?? Promise.resolve(''),
      getSkillContext: this.getSkillContext,
      getRecipeContext: this.getRecipeContext,
      getProfileContext: this.getProfileContext,
      // Feed the configured per-block memory budgets so the volatile ceiling
      // scales with them (never clips recall the owner explicitly asked for).
      getVolatileBlockBudgetSum: (model?: string) => {
        const l = this.getLimits?.()
        if (!l) return 0
        // Use the RESOLVED digest budget (window-scaled when unset), not the raw
        // setting. MemoryService renders the digest to this same resolved size, so
        // if the ceiling were computed from the raw 0/`auto` value instead, a
        // window-scaled digest would exceed the shared volatile budget and be
        // dropped whole — silently removing session continuity from the prompt.
        const window = typeof this.provider.contextWindowFor === 'function' ? this.provider.contextWindowFor(model) : 0
        const digest = digestBudgetFor(window, l.memoryDigestTokenBudget ?? 0)
        return digest + (l.knowledgeContextTokenBudget ?? 0) + (l.experienceTokenBudget ?? 0)
      },
      // Cap the per-turn verbatim history so a large model window doesn't re-send
      // hundreds of thousands of tokens every step (the dominant token drain).
      getHistoryBudgetCap: () => this.getLimits?.().historyTokenBudget ?? 0,
      // The SAME resolver MemoryService renders the digest with, so the summary is
      // asked to fit exactly the share of the prompt reserved for it.
      getDigestTokenBudget: (model?: string) => {
        const window = typeof this.provider.contextWindowFor === 'function' ? this.provider.contextWindowFor(model) : 0
        return digestBudgetFor(window, this.getLimits?.().memoryDigestTokenBudget ?? 0)
      },
      // Code Mode's compact MCP tool index (one line per tool), rendered from
      // this run's registry projection with a surface-hash cache. Absent in
      // the assembler when Code Mode is off — the closure is only called then.
      getMcpToolIndex: (workspace) => this.mcpToolIndexFor(workspace)
    })
  }

  private workspaceTreeProvider?: (cwd: string, opts: { maxTokens: number; maxDepth: number; maxEntries: number }) => Promise<string>

  /** Wire the live File Explorer tree snapshot provider (Turn-1 context pre-injection). */
  setWorkspaceTreeProvider(
    provider: (cwd: string, opts: { maxTokens: number; maxDepth: number; maxEntries: number }) => Promise<string>
  ): void {
    this.workspaceTreeProvider = provider
  }

  /** Attach the live runtime and/or the engine lease broker (composition root). */
  attachLive(live: { hooks?: ILiveRunHooks; leases?: IResourceLeases }): void {
    if (live.hooks) this.liveHooks = live.hooks
    if (live.leases) this.leases = live.leases
  }
  /**
   * The subagent-team runtime. A team member is an ordinary run; these hooks give
   * it its role prompt, its folders, its tool gate and its board inbox. Absent ⇒
   * no teams (tests, lightweight wiring) and nothing changes.
   */
  private teamHooks?: ITeamRunHooks
  attachTeam(hooks: ITeamRunHooks): void {
    this.teamHooks = hooks
  }

  /**
   * Attach the MCP domain inventory reader (composition root, after the MCP
   * service exists — it is constructed AFTER the Orchestrator). Supplies the
   * set of partitioned (big) servers for `load_tools` gating. Absent ⇒ legacy
   * blanket `mcp` behavior everywhere.
   */
  attachMcpInventory(getPartitionedServers?: () => ReadonlySet<string>, getDomainInventory?: () => Record<string, Record<string, number>>): void {
    if (getPartitionedServers) this.getPartitionedServers = getPartitionedServers
    if (getDomainInventory) this.getDomainInventory = getDomainInventory
  }

  /**
   * Attach the unified memory-book index service (composition root, after the
   * service exists — it is constructed AFTER the Orchestrator). Supplies the
   * §5.4 index-first bootstrap the ContextAssembler runs on every turn.
   * Absent ⇒ no index block (prior behaviour).
   */
  attachMemoryBook(
    svc?: {
      bootstrap(opts: { workspace: string; contactId?: string; groupId?: string }): { scope: string } | null
      renderIndex(scope: string): string
    } | null
  ): void {
    const ctx = this.context as unknown as { deps?: Record<string, unknown> } | null
    if (ctx && ctx.deps && svc) ctx.deps['memoryBook'] = svc
  }


  /**
   * The conflict / edit-loop detector.
   *
   * Attached by the composition root. Absent ⇒ no loop guard (prior
   * behaviour), which is why every call site below is optional-chained.
   */
  private loopDetector?: {
    record(attempt: {
      kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer'
      target: string
      fingerprint: string
      taskId: string
      at: number
    }): { blocked: boolean; attempts: number; message?: string }
    recordSuccess(taskId: string, kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer', target: string): void
    recordChange?(taskId: string, target: string, fingerprint: string): { blocked: boolean; attempts: number; message?: string }
    forget?(taskId: string): void
  }

  /**
   * Attach the conflict / edit-loop detector.
   *
   * WITHOUT this, a task that keeps applying the same failing patch spins
   * until the step ceiling — burning tokens and producing conflicting work,
   * and ending in a confusing "failed" rather than a clear "blocked".
   */
  attachLoopDetector(
    detector?: {
      record(attempt: {
        kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer'
        target: string
        fingerprint: string
        taskId: string
        at: number
      }): { blocked: boolean; attempts: number; message?: string }
      recordSuccess(taskId: string, kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer', target: string): void
      recordChange?(taskId: string, target: string, fingerprint: string): { blocked: boolean; attempts: number; message?: string }
      forget?(taskId: string): void
    } | null
  ): void {
    if (detector) this.loopDetector = detector
  }

  /**
   * Record a structured tool failure with the loop detector, and return the
   * message to show the model when the task is looping.
   *
   * Only STRUCTURED failures count: the tools that report a `code` (the file
   * tools' `STALE_REVISION` and `FILE_SCOPE_VIOLATION`) are the ones where
   * repeating the same call cannot succeed. A generic failure ("the command
   * exited 1") is the model's to interpret — a test that fails twice for
   * different reasons is legitimate work, and blocking it would be wrong.
   *
   * Returns undefined when the attempt is fine (or when no detector is
   * attached).
   */
  private noteLoopAttempt(
    taskId: string,
    toolName: string,
    input: Record<string, unknown>,
    result: { text: string; isError?: boolean; code?: string; revision?: string },
    workspace: WorkspaceId
  ): string | undefined {
    const detector = this.loopDetector
    if (!detector) return undefined
    if (!result.isError) {
      // A success clears the counter for the target: the task moved on, so the
      // previous failures no longer describe its behaviour.
      //
      // EVERY counted kind is cleared. Only `patch_rejected` was — a kind no tool
      // reports — so the counters that ARE recorded (stale revision, scope
      // violation) were never reset by a success, and a task that recovered from
      // two stale reads got blocked on its next unrelated one.
      const target = loopTargetOf(toolName, input)
      if (target) {
        for (const kind of LOOP_KINDS) detector.recordSuccess(taskId, kind, target)
      }
      // The change this task produced, so a later write that restores a
      // PEER's version of the same file is spotted as a revert.
      if (target && result.revision) {
        const verdict = detector.recordChange?.(taskId, target, result.revision)
        if (verdict?.message) {
          this.emit({
            type: 'tool_result',
            taskId,
            workspace,
            toolId: 'note',
            result: verdict.message,
            isError: false
          })
        }
      }
      return undefined
    }
    const kind = loopKindOf(result.code)
    // A failure with no structured code is not a loop signal.
    if (!kind) return undefined
    const target = loopTargetOf(toolName, input) ?? toolName
    const fingerprint = `${toolName}:${target}:${stableFingerprint(input)}`
    const verdict = detector.record({ kind, target, fingerprint, taskId, at: Date.now() })
    if (!verdict.blocked) return undefined
    return (
      `${verdict.message ?? 'This task is repeating the same failing operation.'} ` +
      'Do not try it again unchanged: re-read the current state, change the approach, or record the ' +
      'problem and stop.'
    )
  }

  /** Servers whose tools load BY DOMAIN (never by blanket `mcp`). */
  private getPartitionedServers?: () => ReadonlySet<string>
  /** Server id → domain → tool count (for the `load_tools` domain index). */
  private getDomainInventory?: () => Record<string, Record<string, number>>

  /** The partitioned-server set, or undefined when no inventory is attached. */
  private partitionedServers(): ReadonlySet<string> | undefined {
    try {
      const set = this.getPartitionedServers?.()
      return set && set.size > 0 ? set : undefined
    } catch (err) {
      swallow(err, 'orchestrator.partitioned_servers_failed', {}, 'debug')
      return undefined
    }
  }

  /**
   * Code Mode's compact MCP tool index for a workspace, cached by surface
   * hash. Entries come from the registry's UNGATED projection for the
   * workspace (`listFor(workspace, undefined, …)`), so workspace scope and
   * per-tool allow/deny are already enforced — the index can never name a
   * tool the workspace cannot call.
   *
   * A registry revision includes same-name schema/description replacements.
   * Registries without a revision are never cached. Bounded to 8 entries
   * so a fleet that churns cannot grow the map without bound. Best-effort:
   * a failure renders '' (prior behaviour — no index block) rather than
   * breaking the turn.
   */
  private mcpIndexCache = new Map<string, string>()

  private mcpToolIndexFor(workspace: WorkspaceId): string {
    try {
      const revision = this.tools.catalogRevision?.()
      const offeredCounts = this.getMcpOfferedCounts?.() ?? {}
      const key = `${workspace}:${revision}:${JSON.stringify(offeredCounts)}`
      const cached = this.mcpIndexCache.get(key)
      if (cached !== undefined) return cached
      const defs = this.tools.listFor(workspace, undefined, undefined, false) as Array<{ function?: { name?: string; description?: string } }>
      const entries = mcpToolEntriesFromDefs(defs)
      if (entries.length === 0) return ''
      // Per-server schema-token estimate (the creative extra): what each
      // server's FULL schemas would cost if blanket-loaded, from the defs
      // already in hand — the index header prints it so the saving Code Mode
      // makes is visible per server. Engine servers are excluded (never
      // index-gated, so their estimate would be misleading here).
      const defsByServer = new Map<string, unknown[]>()
      for (const d of defs) {
        const name = d?.function?.name
        if (typeof name !== 'string' || !name.startsWith('mcp__')) continue
        const single = mcpSingleToolOf(name)
        if (!single || ENGINE_MCP_SERVERS.has(single.server)) continue
        const bucket = defsByServer.get(single.server) ?? []
        bucket.push(d)
        defsByServer.set(single.server, bucket)
      }
      const schemaTokens: Record<string, number> = {}
      for (const [server, serverDefs] of defsByServer) {
        const tokens = estimateToolTokens(serverDefs)
        if (tokens > 0) schemaTokens[server] = tokens
      }
      const rendered = renderMcpToolIndex(entries, workspace, { offeredCounts, schemaTokens })
      if (revision !== undefined) this.mcpIndexCache.set(key, rendered)
      while (this.mcpIndexCache.size > 8) {
        const oldest = this.mcpIndexCache.keys().next().value
        if (oldest === undefined) break
        this.mcpIndexCache.delete(oldest)
      }
      return rendered
    } catch (err) {
      swallow(err, 'orchestrator.mcp_index_build_failed', { workspace }, 'warn')
      return ''
    }
  }

  /**
   * The tool gate for one run. Ordinary runs never see the live-only tools (task
   * controls, report_progress, ask_parent); a live run sees exactly what its role
   * allows. Applied to the offered catalog AND to execution.
   *
   * `load_tools` is offered ONLY to workers, never to the main — by design, not
   * by omission. The main's allowlist (`MAIN_DIRECT_TOOLS`) is fixed: every tool
   * outside it is refused at execution, so a load could only ever re-add
   * `schedule_wake` (already in its base set) while telling the model it had
   * gained tools it cannot call. Its expansion path is `delegate_task`.
   */
  private toolGateFor(live: LiveRunRef | undefined): (name: string) => boolean {
    const hooks = this.liveHooks
    if (!live || !hooks) return (name) => !isLiveOnlyTool(name)
    return (name) => name === LOAD_TOOLS_NAME ? live.role === 'worker' : hooks.allows(live, name)
  }

  /** The latest live-context reading for a session (IPC: the gauge's hydrate). */
  contextStateForSession(sessionId: string): ContextState | null {
    return sessionId ? this.ledger.latestForSession(sessionId) : null
  }

  /** The latest live-context reading for one memory scope (e.g. `whatsapp#<jid>`). */
  contextStateForScope(scope: string): ContextState | null {
    return scope ? this.ledger.latest(scope) : null
  }

  /** Growth accounting for the live-context ledger (P4-1). */
  ledgerAccounting(): { live: number; evicted: number; cap: number } | null {
    return this.ledger.accounting()
  }

  async run(opts: RunOptions): Promise<void> {
    const { taskId, workspace, prompt, signal } = opts
    const memKey = opts.memoryKey ?? workspace
    // Clean text for titles, episode goals and triviality — the model still
    // gets the full `prompt` (with style/relay steering), but anything
    // user-visible uses the raw text so internal blocks never leak into the UI.
    // Falls back to stripping known steering prefixes for callers that predate
    // displayPrompt (old relays, desktop send without displayText).
    const cleanPrompt = opts.displayPrompt?.trim() ? opts.displayPrompt.trim() : stripInternalSteering(prompt)
    // SCOPE↔SESSION relationship check (probe 4 — relationshipsPreserved). The
    // run writes every turn into the `memKey` scope; when the caller also names
    // the session, the two must agree, or turns land in one conversation's
    // window while bound to another session's transcript — a silent graft.
    // Fail-loud (warn), never blocking: ChatService.adoptConversation is what
    // refuses cross-workspace adoption; this names drift that reaches the loop.
    if (opts.sessionId && !relationshipsPreserved(memKey, opts.sessionId)) {
      log.warn('run scope/session relationship drift — memory scope and session disagree', {
        taskId,
        memKey,
        sessionId: opts.sessionId
      })
    }
    // LIVE RUNTIME role (the voice session's main assistant, or a delegated
    // background task). Honoured only when the live runtime is attached — without
    // it the run is an ordinary turn, never a half-configured live one.
    const live: LiveRunRef | undefined = opts.live && this.liveHooks ? opts.live : undefined
    if (opts.live && !live) log.warn('live run requested but no live runtime is attached — running as a normal turn', { taskId })
    const liveGate = this.toolGateFor(live)
    // Team gate on top: a member never spawns its own team, and member-only
    // coordination tools stay out of every other run's catalog.
    const teamHooks = this.teamHooks
    const toolAllowed = teamHooks ? (name: string): boolean => liveGate(name) && teamHooks.allows(taskId, name) : liveGate
    const teamBlock = teamHooks?.promptBlockFor({ taskId, workspace }) ?? ''
    const teamDirs = teamHooks?.dirsFor(taskId) ?? null

    // Bind this run to its SESSION before anything is emitted, so even the first
    // `started` event carries it. The voice scope maps to its permanent session
    // (not undefined): an unstamped spoken turn fails open in the reducer and
    // renders into whichever TYPED session is on screen. Bare/channel scope keys
    // stay unstamped — those surfaces are single-session and stay unstamped.
    const runSessionId = sessionIdForScopeKey(memKey)
    if (runSessionId) this.sessionByTask.set(taskId, runSessionId)

    // ── SESSION TOKEN BUDGET (limits.sessionTokenBudget) ───────────────────
    // Cumulative fresh-input + output spend for the whole SESSION, across
    // every run in it — typed turns, live turns, subagent runs charged to
    // their parent session, resumed runs. SAME accounting as the per-run
    // TokenBudget (cache reads excluded — only cache writes count as fresh
    // input); the spent total lives in the ContextLedger entry of the budget
    // scope and is persisted, so a new run, a resume, or a restart never
    // resets it — only a new session (different session id) does.
    //
    // Identity: a team member charges its PARENT session (parentSessionId /
    // parentMemKey, set by TeamService); every other run charges its own
    // session; a run with no session id (bare/channel keys) charges its
    // scope, which IS its one continuing conversation. The limit is read live
    // per run, 0 = unlimited (Infinity), exactly like taskTokenBudget.
    const budgetSessionId = opts.parentSessionId ?? opts.sessionId ?? runSessionId ?? memKey
    const budgetScope =
      opts.parentMemKey ??
      (opts.parentSessionId ? this.ledger.scopeForSession(opts.parentSessionId, workspace) : memKey)
    const configuredSessionBudget = opts.ignoreSessionTokenBudget
      ? 0
      : (this.getLimits?.().sessionTokenBudget ?? DEFAULT_SESSION_TOKEN_BUDGET)
    const sessionBudgetLimit = configuredSessionBudget === 0 ? Number.POSITIVE_INFINITY : configuredSessionBudget
    /** Spent vs budget for this session right now (null when unlimited). Read
     *  fresh from the ledger on every call so a concurrent run in the same
     *  session (a member charging its parent) is visible immediately. */
    const sessionBudgetView = (): { spent: number; budget: number; exhausted: boolean } | null => {
      if (!Number.isFinite(sessionBudgetLimit)) return null
      const spent = this.ledger.sessionSpent(budgetScope, budgetSessionId)
      return { spent, budget: sessionBudgetLimit, exhausted: spent >= sessionBudgetLimit }
    }
    const sessionBudgetSummary = (): string => {
      const v = sessionBudgetView()
      return v ? `${v.spent.toLocaleString()} / ${v.budget.toLocaleString()} tokens` : 'unlimited'
    }
    const sessionBudgetExceeded = (): boolean => sessionBudgetView()?.exhausted === true
    /** The session-budget fields for the `context_breakdown` event ({} when unlimited). */
    const sessionBudgetBreakdownFields = (): {
      sessionTokensSpent?: number
      sessionTokenBudget?: number
      sessionBudgetExhausted?: boolean
    } => {
      const v = sessionBudgetView()
      return v ? { sessionTokensSpent: v.spent, sessionTokenBudget: v.budget, sessionBudgetExhausted: v.exhausted } : {}
    }
    /**
     * Warn once at 80% of the CURRENT budget (re-arms if the owner raises it).
     * Called after every charge and once at run start, so a session that
     * crossed the line while idle (a member spent it, the budget was lowered)
     * still warns exactly once instead of on every turn.
     *
     * NOT from a member run: its notice would land on the child session's
     * stream (which the owner is not watching) AND set the warned flag, so
     * the parent session's next own run would never warn. A member charges
     * but stays silent — the parent warns once on its next run, and the team
     * budget's own 80% board/lead warning covers member spend meanwhile.
     */
    const maybeWarnSessionBudget80 = (): void => {
      if (opts.parentSessionId) return
      const v = sessionBudgetView()
      if (!v || v.exhausted || v.spent < v.budget * 0.8) return
      if (this.ledger.sessionWarnedFor(budgetScope, v.budget)) return
      this.ledger.markSessionWarned(budgetScope, v.budget)
      this.ledger.persist(budgetScope, budgetSessionId)
      this.emit({
        type: 'notice',
        taskId,
        workspace,
        text:
          `Session token budget 80% used: ${v.spent.toLocaleString()} / ${v.budget.toLocaleString()} tokens spent in this session. ` +
          'New runs will be refused once it is spent — start a new session to continue, or raise limits.sessionTokenBudget in settings.json.',
        level: 'warn'
      })
    }
    /**
     * Charge one turn's usage to the session budget — fresh input only +
     * output, at the SAME call site and with the SAME formula as the per-run
     * TokenBudget. Persists on the exhaustion transition (the loop-top /
     * pre-tool checks stop the run from the persisted total); the 80% path
     * persists inside the warning itself. The compaction summarizer's spend
     * is NOT charged here — same as the per-run budget, which never sees it
     * (it is emitted as a detached `usage` event); it still lands in
     * SessionService's raw per-session usage totals.
     */
    const chargeSessionBudget = (freshInput: number, output: number): void => {
      // A member of an unlimited-budget team opts out of the parent session's
      // budget: its spend is tracked on the team record, not charged here, so
      // an unbounded team cannot lock its own orchestrator out of the session.
      if (opts.ignoreSessionTokenBudget) return
      this.ledger.chargeSessionBudget(budgetScope, budgetSessionId, freshInput, output)
      if (!Number.isFinite(sessionBudgetLimit)) return
      if (sessionBudgetExceeded()) this.ledger.persist(budgetScope, budgetSessionId)
      else maybeWarnSessionBudget80()
    }

    // Advance this conversation's run counter and unload tool groups it has
    // stopped using. Must run BEFORE the context assembly below, because the
    // context breakdown reports the tool cost of the very set this decides.
    this.beginToolRun(memKey)
    const isCollabMode = workspace === 'code' && opts.mode === 'collaborative' && !teamBlock
    if (isCollabMode) {
      let set = this.toolGroups.get(memKey)
      if (!set) {
        set = new Map()
        this.toolGroups.set(memKey, set)
      }
      set.set('team', this.toolRuns.get(memKey) ?? 1)
    }

    // CODE MODE: code workspace, typed run, owner-enabled — either per-run
    // (`opts.codeMode`) or the persisted `settings.code.codeMode` toggle.
    // Never auto-enabled by keyword, never for live runs (their prompt comes
    // from the live runtime) or team members (lean subagent stack). Off ⇒
    // every path below behaves exactly as before.
    // Code Mode applies to both `code` and `assistant` owner workspaces so MCP
    // tool schemas stay dynamically loaded on demand across primary workspaces.
    const codeMode =
      (workspace === 'code' || workspace === 'assistant') &&
      !live &&
      !teamBlock &&
      (opts.codeMode ?? this.getCodeMode?.() ?? false)

    // Voice/island turns fit a tighter per-turn history budget (inside the
    // context engine) to lower time-to-first-token, and log first-token latency.
    // Typed turns are entirely unaffected: `voiceTurn` is false for them.
    const voiceTurn = !!(opts.voice || opts.island)
    const runStartedAt = Date.now()
    let firstTokenLogged = false
    // Fired (only for voice turns — see the streamTurn call site) on the first
    // streamed token, logging time-to-first-token. Idempotent: logs once per run.
    const markFirstToken = (): void => {
      if (firstTokenLogged) return
      firstTokenLogged = true
      const now = Date.now()
      log.info('voice first-token', {
        taskId,
        workspace,
        msToFirstToken: now - runStartedAt,
        at: now
      })
    }

    // A run inside its own git worktree (an isolated subagent) resolves relative
    // paths against the worktree — report THAT root, so the editor and the change
    // attribution open the file the agent actually wrote.
    const startedProjectRoot = currentWorktreeRoot() ?? pinnedProjectRoot()
    this.emit({
      type: 'started',
      taskId,
      workspace,
      title: deriveTitle(cleanPrompt),
      // The conversation this run belongs to (a WhatsApp chat JID, or the master
      // console). Lets the renderer keep one chat's timeline out of another's.
      ...(memKey.includes('#') ? { conversationId: memKey.slice(memKey.indexOf('#') + 1) } : {}),
      // The project root this turn is PINNED to (the shared holder can change
      // at any time). The renderer uses it to resolve agent-supplied relative
      // paths instead of the live view root, which may have moved on.
      ...(startedProjectRoot ? { projectRoot: startedProjectRoot } : {}),
      // ephemeralPrompt (set by ChatService for internally-generated turns —
      // e.g. the island's spoken welcome cue) means this turn has no real user
      // message: don't surface it as a visible chat task in any window.
      ...(opts.ephemeralPrompt ? { hidden: true } : {})
    })

    // SESSION BUDGET — refuse to START a run in a spent session, before any
    // assembly or compaction work (a compaction cycle could otherwise spend
    // an LLM summary on a session that cannot run). The `started` event above
    // already went out, so the turn appears in the timeline and ends at once
    // with `context_exhausted` — the same classification as the per-run
    // exhaustion, so existing handling applies. The refusal is derived from
    // the persisted spent total, so it survives resume and restart until the
    // owner starts a new session or raises the limit.
    if (sessionBudgetExceeded()) {
      this.emit({
        type: 'notice',
        taskId,
        workspace,
        text:
          `Session token budget exhausted (${sessionBudgetSummary()}). This session cannot run any more turns — ` +
          'start a new session to continue, or raise limits.sessionTokenBudget in settings.json.',
        level: 'warn'
      })
      this.ledger.persist(budgetScope, budgetSessionId)
      this.finish(taskId, workspace, 'context_exhausted')
      return
    }
    // Already past 80% when this run starts — warn once now (the mid-run
    // crossing is caught by chargeSessionBudget instead).
    maybeWarnSessionBudget80()

    // Assemble the system prompt + volatile memory blocks and run the per-turn
    // compaction seam. The context engine owns context budgeting (the shared
    // volatile-block cap + the history-fit); the Orchestrator keeps the bus +
    // logger, so notices/logs keep their existing shape and scope.
    const island = !!opts.island
    // Measure the TOOL SCHEMAS this turn will send, BEFORE assembling. Two
    // consumers need the same number and it must be the same number:
    //   • the compaction trigger (the wire bills tool schemas against the window,
    //     so a trigger that ignores them lands above the wire's fitting ceiling —
    //     see `compactTriggerFor`);
    //   • the meter's context breakdown further down.
    // Computed once here and reused, so this is not extra work: the breakdown
    // already built exactly this list, just later.
    //
    // Warm the model registry FIRST so the reserve is sized against the REAL
    // window. `measureTurnTools` reads `contextWindowFor()` synchronously, and on
    // a cold start (or right after a provider switch flushes the caches) that
    // answers with the 200K default for a 1M-window model — the trigger then
    // fired at ~5x the intended rate for exactly one turn. The assembler's own
    // warm below becomes a no-op once this has run. Bounded: a provider that
    // hangs on `/models` must not hold the turn before it has even started.
    const initialMemberModel = teamHooks?.modelFor?.(taskId)
    let effectiveModel = opts.model ?? initialMemberModel?.model
    let reasoningEffort = opts.reasoningEffort ?? initialMemberModel?.reasoningEffort
    await warmModelWithin(this.provider, effectiveModel)
    // Resolve the provider's configured model after warming. A parent run makes
    // this concrete selection available to TeamService before any spawn tool can
    // launch children, so their default is the model the parent is actually using.
    effectiveModel = effectiveModel || this.provider.activeModelInfo?.()?.id
    if (!teamBlock && effectiveModel) teamHooks?.setParentModel?.(taskId, effectiveModel)
    // Trivial FRESH first turn — computed HERE (before measuring tools) so the
    // reserve matches step 0's CORE-only catalog (see streamTurn). Previously
    // the reserve used the full 39/40-tool catalog (~11.6k tok) while step 0
    // sent 10 core tools (~3.5k) — inflating overhead by ~8k tokens, making the
    // compaction trigger fire early and the meter over-report tools on greetings.
    const ownerPrivileged = this.isOwnerPrivilegedWa(workspace, memKey, opts.ownerRelay)
    const trivialFreshForReserve =
      !live &&
      !isCollabMode &&
      !opts.ephemeralPrompt &&
      isTrivialTurn(cleanPrompt) &&
      (this.memory?.recall(memKey)?.length ?? 0) <= 1
    let turnTools = this.measureTurnTools(workspace, memKey, voiceTurn, live, toolAllowed, trivialFreshForReserve, ownerPrivileged, codeMode, Boolean(teamBlock), effectiveModel)
    const refreshTurnTools = () => {
      turnTools = this.measureTurnTools(workspace, memKey, voiceTurn, live, toolAllowed, trivialFreshForReserve, ownerPrivileged, codeMode, Boolean(teamBlock), effectiveModel)
      return turnTools
    }
    // Lazy groups this workspace can actually load — the same set the
    // `load_tools` menu is built from (see loadableGroupsFor). The system
    // prompt's group list is filtered to exactly these, so the prompt and the
    // menu agree.
    const lazyGroups = this.loadableGroupsFor(workspace, ownerPrivileged, toolAllowed)
    // One assembly input for the turn start AND for any forced re-assembly later
    // in the run (mid-run compaction, provider overflow) — always measures fresh
    // active tool schemas so mid-run `load_tools` and compaction releases stay exact.
    const assemble = (force?: 'mid_run' | 'context_exhausted'): Promise<AssembledContext> => {
      const currentTools = force ? refreshTurnTools() : turnTools
      return this.context.assemble({
        workspace,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        memKey,
        prompt,
        cleanPrompt,
        voice: !!opts.voice,
        island,
        voiceTurn,
        toolReserve: currentTools.reserve,
        // Every local estimate the decision uses is scaled by this conversation's
        // measured real/estimate ratio — the same number the meter applies.
        calibration: this.ledger.calibrationFor(memKey).ratio,
        // Backstop only: the provider's REAL last input (includes one-off payloads).
        lastInputTokens: this.lastInputByKey.get(memKey),
        // Let the seam AWAIT the LLM summary when it compacts, so this turn's context
        // already carries it instead of running on the mechanical digest while the
        // summary lands later (the compaction race).
        llmCompaction: this.getLimits?.().llmCompaction !== false,
        ...(opts.ownerRelay ? { ownerRelay: true } : {}),
        ...(force ? { force, anchor: prompt } : {}),
        // A live run's role prompt replaces the workspace's typed/voice base. Read
        // fresh on every assembly: the main assistant's TASKS block changes as
        // background tasks report.
        ...(live && this.liveHooks ? { live: { role: live.role, ...this.liveHooks.promptFor(live, { workspace, memKey, taskId }) } } : {}),
        // A team member's role + coordination contract, and its own folders.
        ...(teamBlock ? { teamBlock } : {}),
        ...(teamDirs ? { agentDirs: teamDirs } : {}),
        ...(isCollabMode ? { collabMode: true } : {}),
        ...(codeMode ? { codeMode: true } : {}),
        ...(lazyGroups ? { lazyGroups } : {}),
        signal
      })
    }
    let ctx = await assemble()


    if (voiceTurn) {
      // Log-only latency instrumentation: the carryover this voice turn was
      // fitted with, paired with the `voice first-token` line above. The budget
      // is the same one typed turns use — voice only changes how the reply is
      // rendered, so this reports the shared figure rather than a voice rule.
      log.info('voice context trim', {
        taskId,
        workspace,
        historyBudget: ctx.historyBudget,
        contextWindow: ctx.contextWindow,
        compactedMessages: ctx.compaction?.compactedMessages ?? 0,
        at: runStartedAt
      })
    }
    if (ctx.compaction && ctx.compaction.compactedMessages > 0) {
      this.releaseToolGroupsOnCompaction(memKey, isCollabMode)
      refreshTurnTools()
      this.announceCompaction(taskId, workspace, memKey, ctx, opts.sessionId)
    }
    // A single-session channel (voice/island + the one continuing Telegram
    // session) still over the hard, registry-derived threshold AFTER compaction
    // is prompted (one-shot) to roll into a fresh session. The reset itself
    // stays user-initiated (renderer -> chat.resetConversation), so this turn's
    // in-flight context is never wiped mid-run.
    if (ctx.shouldPromptNewSession) {
      this.emit({
        type: 'notice',
        taskId,
        workspace,
        text:
          "This session is near the model's context window even after compacting. " +
          'Starting a fresh session will keep replies fast and accurate — this ' +
          'conversation stays saved and you can pick it back up anytime.',
        level: 'warn'
      })
    }

    // Mutable: a mid-run compaction re-assembles the prompt (the digest changed),
    // and the rebuilt request must carry the NEW system messages — the old
    // context_exhausted resume rebuilt the history from compacted memory but kept
    // the stale system prompt, so the turns it had just folded were in neither.
    let systemMessages = ctx.systemMessages

    // THE AGENT-FACING CONTEXT NOTE (see context/contextAwareness.ts).
    //
    // The context meter is an instrument for the OWNER: it renders a percentage a
    // human watches. The model was told NOTHING — no tool exposed the reading and
    // no injected note carried a number, so it could not budget its own tokens; it
    // learned the context was full only from the binary TRIM_NOTICE after the wire
    // had already dropped turns. This message states the live position in the SAME
    // units the meter and the compaction trigger use, so the agent, the meter and
    // the trigger can never disagree.
    //
    // It rides as its OWN system message rather than a history turn: a history
    // turn would accumulate one copy per step, and a user-role note would read as
    // the owner speaking. The stable prefix above still carries the provider's
    // prompt-cache breakpoint, so refreshing this on every step does not bust it.
    const contextNote: ChatMessage = { role: 'system', content: '' }

    /** Re-render the agent's budget note from a measured reading. */
    const refreshContextNote = (state: ContextState): void => {
      const text = renderContextAwareness({
        contextTokens: state.contextTokens,
        usableContext: state.usableContext,
        compactionThreshold: state.compactionThreshold,
        historyTokens: state.historyTokens,
        historyTrigger: ctx.historyTrigger,
        compactions: state.compactions
      })
      contextNote.content = text
    }

    // THE LIVE HISTORY — what the request ACTUALLY carries, as opposed to what
    // the durable window remembers.
    //
    // WHY THIS IS NOT THE DURABLE WINDOW: the durable memory window holds a
    // COMPACTED copy of every turn (one tool result is capped at 192k chars
    // there), while the request carries the FULL-FIDELITY copy (400k chars).
    // Measuring the durable window therefore UNDER-REPORTED the request by up
    // to ~2x. Measured on a live session: the meter read 600k while the
    // provider's real input for the same turn was 932k on a 1M window — so the
    // 85% trigger (841k) never fired, the wire silently trimmed the oldest
    // turns to fit, and those turns never reached the durable digest.
    //
    // The meter and the compaction trigger must measure the SAME quantity the
    // request carries, so this counter is the history half of the numerator.
    // It is maintained incrementally and recomputed on every rebuild (a
    // compaction replaces the request with the compacted window, so the
    // counter must fall with it). The estimator is the same one the wire and
    // the calibration use.
    let liveHistoryTokens = 0

    // CONTEXT BREAKDOWN for the UI meter's hover: the fixed prompt-side overhead
    // re-sent every step — system prompt + memory + skills (from the assembler)
    // plus the tool schemas and their MCP subset (estimated here). All local
    // estimates (the provider returns only the grand total). Re-emitted after a
    // mid-run compaction. Best-effort: a breakdown failure must never affect the turn.
    const emitBreakdown = (): void => {
      try {
        // Reuse the very set measured for the compaction trigger above, so the meter
        // charges for exactly what the request pays for AND the two numbers can
        // never drift apart.
        const isMcpDef = (d: unknown): boolean => {
          const n = (d as { function?: { name?: unknown } })?.function?.name
          return typeof n === 'string' && n.startsWith('mcp__')
        }
        // Per-source overhead: which lazy group / MCP server the tool schemas
        // belong to. MCP servers get `mcp:<server>` (the unit the on-the-wire
        // floods come from); everything else folds into `builtin` (core +
        // narrow built-in groups). One-line attribution so the owner can see
        // "why is the meter at 112k" — REA/IDE/ws-*/etc. — instead of one
        // aggregate figure.
        const sourceOf = (d: unknown): string => {
          const n = (d as { function?: { name?: unknown } })?.function?.name
          return typeof n === 'string' ? toolSourceOf(n) : 'builtin'
        }
        const toolSources: Record<string, number> = {}
        for (const d of turnTools.defs) {
          const src = sourceOf(d)
          toolSources[src] = (toolSources[src] ?? 0) + estimateToolTokens([d])
        }
        const activeGroups = this.activeGroupsFor(memKey, voiceTurn, live, Boolean(teamBlock))
        this.emit({
          type: 'context_breakdown',
          taskId,
          workspace,
          systemPrompt: ctx.breakdown.systemPrompt,
          memory: ctx.breakdown.memory,
          skills: ctx.breakdown.skills,
          tools: turnTools.reserve,
          // How many tool schemas this turn actually offered — the count the
          // meter's `tools` token figure is built from. Emitted for EVERY run
          // (typed, live-main, live-worker, team member) on the same event, so
          // a live-main or member run that somehow re-acquired the full
          // catalog shows up here exactly where a typed run's would.
          toolCount: turnTools.defs.length,
          mcp: estimateToolTokens(turnTools.defs.filter(isMcpDef)),
          toolSources,
          activeGroups: [...activeGroups],
          contextWindow: ctx.contextWindow,
          compactionThreshold: ctx.compactionThreshold,
          // The LIVE history (what the request carries), not the durable
          // window's — same number the ledger measures and the trigger fires
          // on, so the three can never disagree.
          historyTokens: liveHistoryTokens > 0 ? liveHistoryTokens : ctx.historyTokens,
          historyTrigger: ctx.historyTrigger,
          // The effective capacity the live-context bar fills toward (window −
          // reserved output − safety margin). Emitted so the renderer divides by
          // the same number the 85% trigger is a fraction of.
          usableContext: ctx.usableContext,
          // The session's cumulative token spend vs its budget
          // (limits.sessionTokenBudget) — same shape as the other breakdown
          // figures, so the meter can show spent vs budget next to the
          // live-context bar. Absent when the budget is unlimited.
          ...sessionBudgetBreakdownFields()
        })
      } catch (err) {
        log.warn('context breakdown failed', err)
      }
    }
    emitBreakdown()

    // THE LIVE-CONTEXT READING, re-measured whenever it can have changed: now
    // (the post-assembly / post-compaction baseline), after every step's memory
    // writes, and after a mid-run compaction. `toolTokens` is the schema cost the
    // last step actually sent (a `load_tools` mid-run widens it).
    let stepToolTokens = turnTools.reserve
    const measureContext = (): ContextState => {
      // The session's cumulative spend vs its budget, read from the BUDGET
      // scope (a member run's own scope never holds it — the parent's does),
      // so the meter's hydrate carries spent vs budget for this session.
      const budgetView = sessionBudgetView()
      const state = this.ledger.measure(
        memKey,
        {
          workspace,
          // The note is part of the request, so it is part of the overhead. A flat
          // reserve (rather than the note's own measured size) keeps the reading
          // from chasing its own tail — the difference is ~200 tokens against
          // hundreds of thousands.
          overheadTokens: ctx.systemTokens + stepToolTokens + (contextNote.content ? CONTEXT_NOTE_RESERVE_TOKENS : 0),
          // The LIVE history once the request has been built; the durable
          // window before that (the turn-start baseline — the two are the same
          // size then, because the request is built FROM the durable window).
          historyTokens:
            liveHistoryTokens > 0 ? liveHistoryTokens : (this.memory?.estimatedTokensFor?.(memKey) ?? ctx.historyTokens),
          usableContext: ctx.usableContext,
          contextWindow: ctx.contextWindow,
          compactionThreshold: ctx.compactionThreshold,
          ...(effectiveModel ? { model: effectiveModel } : {})
        },
        opts.sessionId,
        budgetView ? { spent: budgetView.spent, budget: budgetView.budget } : undefined
      )
      // Refresh BEFORE emitting: the note is derived from this reading, and every
      // measure point (turn start, after each step's usage, after a fold) is a
      // point where the agent's own budget statement must be current.
      refreshContextNote(state)
      this.emit({ type: 'context_state', taskId, ...state })
      return state
    }
    measureContext()

    // Vision capability of the current model gates screenshot tools in
    // streamTurn (text-only models must not call *_screenshot tools). Read live
    // so switching models mid-conversation updates it immediately.
    let noVision = this.provider.modelVision(effectiveModel) === 'no'

    // Trivial FRESH first turn (a bare greeting that STARTS a conversation):
    // offer only the small core tool set on the first step instead of the full
    // ~59-tool catalog (~8k tokens of schemas). A greeting is answered in one
    // text turn with no tools, and the full catalog returns automatically on
    // the next step or any substantive/continuing turn. Excluded for internal
    // (ephemeral) turns and any conversation that already has history, so a
    // real task is never starved of tools. This is the tool half of the
    // "a bare 'hi' shouldn't cost 30–40k input tokens" fix (the memory half is
    // in ContextAssembler). Computed before measureTurnTools so the reserve
    // matches step 0 — see its const above (same predicate, already evaluated).
    const trivialFresh = trivialFreshForReserve

    // Build (and, on an auto-resume, REBUILD) the request from the durable
    // memory window + the system prefix. Rebuilding after a context-exhaustion
    // compaction lets a resumed attempt run with a smaller, still-coherent
    const rebuildMessages = (): ChatMessage[] => {
      // Durable memory holds the COMPACT results (images stripped, by design), so
      // restore the newest retained frame before handing the history back — a
      // rebuild must not leave a vision model with a transcript that says it
      // captured the screen but carries no image.
      const hist = reattachRetainedFrame(this.memory?.recall(memKey) ?? [], this.retainedFrames.get(memKey))
      // The stored turn is the display text; the model gets this turn's full prompt.
      const tail: ChatMessage[] = hist.length > 0 ? (opts.ephemeralPrompt ? hist : withTurnPrompt(hist, prompt, opts.displayPrompt)) : []
      const promptTurn: ChatMessage[] =
        opts.ephemeralPrompt || hist.length === 0 ? [{ role: 'user' as const, content: prompt }] : []
      // The request now carries EXACTLY this history — recount it. A rebuild
      // after a compaction REPLACES the history with the compacted window, so
      // the counter has to follow it down (that is what makes the meter step
      // back after a fold instead of keeping the pre-compaction peak).
      liveHistoryTokens = [...tail, ...promptTurn].reduce((n, m) => n + estimateMessageTokens(m), 0)
      // The context note goes LAST so the request shape is
      // [stable prompt, volatile blocks, context note, history...] — history stays
      // contiguous for prompt caching, and a rebuild carries the current note.
      const note = contextNote.content ? [contextNote] : []
      return [...systemMessages, ...note, ...tail, ...promptTurn]
    }
    let messages: ChatMessage[] = rebuildMessages()
    // Re-measure immediately after rebuildMessages() populates liveHistoryTokens
    // so the frontend context gauge never starts a turn with a stale 0-history reading.
    measureContext()

    // Probe 2 — INTENT PRESERVED ACROSS RETRY. An auto-resume rebuilds the request
    // from durable memory (compacted on context exhaustion). Freeze the owner's
    // original intent BEFORE any tool can mutate state, then verify every rebuilt
    // request still carries it: a retry must replay the original intent, not the
    // mutated partial state a failed/aborted tool left behind.
    const originalIntent = prompt.trim()
    const intentPreservedAcrossRetry = (candidate: ChatMessage[]): boolean =>
      !originalIntent ||
      candidate.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes(originalIntent))

    // Debug capture: full turn-start context (system prompt, tool schemas,
    // per-block memory + token breakdown) — the orchestrator half of the
    // initial-context dump. The wire half (post-fit body) is captured in
    // ProviderService; both land in the same JSONL file, one line per layer.
    captureWireBody({
      layer: 'orchestrator',
      timestamp: new Date().toISOString(),
      workspace,
      taskId,
      memKey,
      sessionId: opts.sessionId ?? null,
      isFreshFirstCall: (this.memory?.recall(memKey)?.length ?? 0) <= 1,
      trivialFresh,
      prompt,
      workingDirectory: ctx.workingDirectory ?? '',
      agentPrivateDir: ctx.agentPrivateDir ?? '',
      agentSharedDir: ctx.agentSharedDir ?? '',
      systemPromptStable: ctx.systemMessages[0] ? String((ctx.systemMessages[0] as { content?: unknown }).content ?? '') : '',
      systemPromptVolatile: ctx.systemMessages[1] ? String((ctx.systemMessages[1] as { content?: unknown }).content ?? '') : '',
      messages,
      tools: turnTools.defs,
      toolNames: (turnTools.defs as Array<{ function?: { name?: unknown }; name?: unknown }>)
        .map((d) => d?.function?.name ?? d?.name)
        .filter((n): n is string => typeof n === 'string'),
      toolCount: turnTools.defs.length,
      toolTokens: turnTools.reserve,
      breakdown: ctx.breakdown,
      systemTokens: ctx.systemTokens,
      admittedBlocks: ctx.admittedBlocks ?? [],
      omittedBlocks: ctx.omittedBlocks ?? [],
      memoryBlocks: ctx.memoryBlocks ?? [],
      historyTokens: ctx.historyTokens,
      historyBudget: ctx.historyBudget,
      overheadTokens: ctx.overheadTokens,
      contextWindow: ctx.contextWindow,
      usableContext: ctx.usableContext,
      compactionThreshold: ctx.compactionThreshold,
      initialContextBudget: ctx.initialContextBudget,
      compactPrompt: ctx.compactPrompt,
      minimalTools: ctx.minimalTools
    })

    // FORCED COMPACTION — mid-run (the context crossed the threshold between two
    // steps) or after a provider overflow. The same pipeline as the turn-start
    // seam; afterwards the request is rebuilt on the fresh system prompt and the
    // compacted memory. If a forced cycle could not shed anything (the window is
    // already at its floor), `midRunFloor` stops the next step from retrying
    // until the context has grown by another 5% of usable — no fold loop.
    let midRunFloor = 0
    const recompact = async (force: 'mid_run' | 'context_exhausted'): Promise<void> => {
      try {
        const next = await assemble(force)
        ctx = next
        systemMessages = next.systemMessages
        if (next.compaction && next.compaction.compactedMessages > 0) {
          this.releaseToolGroupsOnCompaction(memKey, isCollabMode)
          refreshTurnTools()
          this.announceCompaction(taskId, workspace, memKey, next, opts.sessionId)
        }
      } catch (err) {
        log.warn('forced compaction failed; continuing on the current context', { taskId, force, err })
      }
      // Rebuild FIRST, then report: the breakdown describes the history the
      // request now carries, and the rebuild is what replaces the pre-fold
      // history with the compacted one. Reporting before the rebuild left the
      // meter showing the pre-compaction size for one more step.
      messages = rebuildMessages()
      emitBreakdown()
      const after = measureContext()
      midRunFloor = after.contextTokens + Math.floor(ctx.usableContext * 0.05)
    }

    // Episode accumulators: assembled deterministically as the task runs and
    // recorded on the finish path (off the ReAct loop). Captures the tools it
    // used, files it touched, errors it hit, and how many steps it took.
    const startedAt = Date.now()
    const toolsUsed = new Set<string>()
    const filesTouched: string[] = []
    const errors: { tool: string; message: string }[] = []
    let steps = 0

    // Idempotency guard: the ReAct loop always finishes via a single
    // `return doneWith(...)`, but guard against a future refactor (or an error
    // path layered on top of a normal finish) double-recording the episode /
    // double-emitting `done`.
    let finished = false
    // The run loop funnels EVERY stop through `doneWith`, which accepts the FULL
    // DoneReason taxonomy so each stop site can record its specific cause; the
    // recorded episode `outcome` is mapped down to the narrow EpisodeOutcome set
    // via `toEpisodeOutcome`.
    const doneWith = (reason: DoneReason): void => {
      if (finished) return
      finished = true
      const draft: EpisodeDraft = {
        taskId,
        workspace,
        scope: memKey,
        goal: cleanPrompt,
        startedAt,
        outcome: toEpisodeOutcome(reason),
        stepCount: steps,
        toolsUsed: [...toolsUsed],
        filesTouched,
        errors
      }
      // The episode log is bookkeeping. A throw from it must never cost the
      // run its terminal `done`, which is what ends the task in the UI and
      // carries the real stop reason.
      try {
        this.episodes?.record(draft)
      } catch (err) {
        log.warn('episode record failed; finishing the run anyway', taskId, err)
      }
      // Write the ledger through ONCE per run (not per step): the reading a
      // restored session's gauge hydrates from is the one it ended the run on.
      this.ledger.persist(memKey, opts.sessionId)
      // The session budget may live on ANOTHER scope's entry — a member run
      // charges its parent session's record — so persist that entry too, or
      // the spend this run charged would be lost on restart.
      if (budgetScope !== memKey) this.ledger.persist(budgetScope, budgetSessionId)
      if (!teamBlock) teamHooks?.clearParentModel?.(taskId)
      return this.finish(taskId, workspace, reason)
    }

    // Loop detection and the token ceiling belong to the TASK, not to one attempt
    // (Wave 3.3). They used to be constructed inside `runReactLoop`, which the
    // auto-resume driver re-enters up to `autoResumeMax` times — so each resume
    // handed back a fresh 2M-token allowance and forgot every repetition it had
    // already seen. The real ceiling was `(maxResume + 1) × DEFAULT_MAX_TOKENS`,
    // and an agent stuck in a loop was un-stuck only until it resumed. Hoisted
    // here they mean what their names say: one budget and one memory per task.
    const loopDetector = new LoopDetector()
    // 0 = UNLIMITED (no token ceiling). Runaway protection still comes from the
    // LoopDetector (repeated identical calls) and `limits.maxSteps`; the token
    // ceiling is a separate, optional safeguard. The old `|| DEFAULT_MAX_TOKENS`
    // treated a configured 0 as "unset" and silently re-imposed the 2M default,
    // which cancelled long creative runs (e.g. a full reel) mid-flight. `?? `
    // keeps the 2M default only when the limit is genuinely absent.
    const configuredBudget = opts.taskTokenBudget ?? this.getLimits?.().taskTokenBudget ?? DEFAULT_MAX_TOKENS
    const tokenBudget = new TokenBudget(
      configuredBudget === 0 ? Number.POSITIVE_INFINITY : configuredBudget
    )

    // Set when the attempt that just stopped did so because the provider had
    // already retried its request and given up. Reset at the start of every
    // attempt, so it always describes the most recent stop.
    let providerRetriesExhausted = false

    // The single-attempt ReAct loop. Returns a terminal DoneReason instead of
    // finalizing, so the auto-resume driver below can re-enter it on a
    // recoverable abnormal stop while preserving progress (durable memory + the
    // episode accumulators above).
    const runReactLoop = async (): Promise<DoneReason> => {
      providerRetriesExhausted = false
      /**
       * A tool_use turn was persisted and its matching tool_result turn has NOT
       * been (Wave 3.1). Sealed on every exit path by the `finally` below.
       *
       * Without this, three early returns — the pre-execution token-budget stop
       * and the two abort checks around the tool batch — left DURABLE memory and
       * the session transcript ending on an assistant turn with `toolUses` and no
       * results. `normalizeConvo` heals the wire request by DROPPING the unmatched
       * tool_use, so it no longer 400s, but the model then has no record that it
       * called the tool at all: it re-plans from scratch and may repeat a
       * destructive action it already performed. Sealing writes the truth instead.
       */
      let unsealed: {
        calls: Array<{ id: string; name: string }>
        note: string
        /**
         * The LIVE, in-progress result slots of the batch these calls belong to
         * (same array `execCall` writes into, index-aligned with `calls`), or null
         * before the batch starts. A slot is `undefined` while its call has not
         * produced a result yet.
         *
         * WHY: the seal below used to stamp EVERY owed call "did not complete",
         * including calls that had ALREADY RUN — and the batch aborts check
         * `signal.aborted` AFTER awaiting the tools, so the common case is that
         * some (often all) of them finished. Durable memory then told the model a
         * `write_file` / `send_message` / `run_command` never happened, so the next
         * attempt re-ran it: a real side effect executed twice and reported as a
         * first attempt. Keeping the produced results lets the seal write the
         * truth per call instead of one blanket falsehood.
         */
        results: Array<ToolResultPayload | undefined> | null
      } | null = null

      /**
       * Write the tool_result turn owed by `unsealed`, if any.
       *
       * One result per call. A call that never produced a result is marked
       * `isError` so the model treats it as a failed step rather than a silent
       * success, carrying WHY it never ran; a call that DID complete keeps its real
       * result (prefixed with why the run stopped, so the model knows not to repeat
       * it). Persisted to both memory and the transcript, exactly like a real
       * results turn, so the rehydrated history is balanced.
       */
      const sealToolUses = (): void => {
        const owed = unsealed
        unsealed = null
        if (!owed || opts.ephemeralPrompt) return
        // Do NOT seal a conversation another task has already taken over. This
        // runs in a `finally`, i.e. a microtask after the abort, by which point a
        // superseding `start()` may already have appended the user's new message.
        // Appending the seal then puts a tool_result turn AFTER an unrelated user
        // turn: `repairToolPairs` sees the pair split and strips both sides, so
        // the tool trail is lost and the transcript is permanently out of order.
        // Leaving the tool_use unpaired is strictly better — the repair pass
        // handles it on read, in place, without reordering anything.
        if (opts.isSuperseded?.()) {
          log.warn('skipping tool-use seal: conversation superseded', { taskId })
          return
        }
        const sealTurn: ChatMessage = {
          role: 'user',
          content: '',
          toolResults: owed.calls.map((c, i) => {
            const done = owed.results?.[i]
            // A result already exists for this call: record what it actually
            // returned. The note still rides along (the model must know the run was
            // interrupted here, so a follow-up continues from AFTER this effect),
            // but the outcome is no longer misreported as "never ran". `isError`
            // mirrors the real result so a successful mutation is not read as a
            // failure and repeated.
            if (done) {
              return {
                ...done,
                toolUseId: c.id,
                content:
                  `Tool ${c.name} already produced this result, then the run stopped before it ` +
                  `could continue (${owed.note}). Do NOT repeat this call to "retry" it:\n${done.content}`,
                isError: done.isError
              }
            }
            return {
              toolUseId: c.id,
              content: `Tool ${c.name} did not complete: ${owed.note}. Outcome unknown; verify any effect before repeating.`,
              isError: true
            }
          })
        }
        // Cap the preserved text (and drop nothing else) exactly like the normal
        // results path does — a sealed turn must not be the one place a 2 MB read
        // lands in durable memory verbatim.
        const compactSeal = compactToolResults(sealTurn)
        // Persist FIRST so the memory entry carries its transcript row id (the
        // compaction watermark's anchor). Same order at every durable write below.
        const sealRef = this.persistTurn?.(taskId, compactSeal)
        this.memory?.remember(memKey, compactSeal, sealRef || undefined)
      }

      try {
      const configuredMaxSteps = opts.maxSteps ?? this.getLimits?.().maxSteps ?? DEFAULT_MAX_STEPS
      // 0 (or less) = UNLIMITED steps for this run (unlimited-budget team member).
      const maxSteps = configuredMaxSteps <= 0 ? Number.POSITIVE_INFINITY : configuredMaxSteps
      // Consecutive stalled/empty turns re-requested in place during THIS
      // attempt. Reset on any productive turn; bounds an intermittent empty-
      // completion streak so it never silently ends the run (see
      // MAX_EMPTY_TURN_RETRIES). A fresh attempt (auto-resume) starts it at 0.
      let emptyTurnRetries = 0
      let truncationAnchorRetried = false
      let modelSwapRetries = 0
      for (let step = 0; step < maxSteps; step++) {
        if (signal.aborted) return 'cancelled'

        // Token budget enforcement: stop before we burn unbounded tokens. This
        // is a CONTEXT/token-budget stop (the run's hard token ceiling), not the
        // step-count runaway limit — classify it as `context_exhausted` so the
        // specific cause is preserved. (The step-count limit below stays
        // `max_steps`.)
        if (tokenBudget.exceeded) {
          this.emit({
            type: 'notice',
            taskId,
            workspace,
            text: `Token budget exceeded (${tokenBudget.summary}). Stopping run.`,
            level: 'warn'
          })
          errors.push({ tool: '', message: `token budget exceeded: ${tokenBudget.summary}` })
          return 'context_exhausted'
        }

        // Session budget enforcement: same classification as the per-run
        // ceiling (`context_exhausted`), checked at the same loop-top point —
        // so a session that went over budget while this run was between steps
        // (a member charging its parent, a concurrent run) stops here, and a
        // run that STARTS spent never reaches this point at all (the early
        // gate in run() refuses it before assembly).
        if (sessionBudgetExceeded()) {
          this.emit({
            type: 'notice',
            taskId,
            workspace,
            text: `Session token budget exhausted (${sessionBudgetSummary()}). Stopping run.`,
            level: 'warn'
          })
          errors.push({ tool: '', message: `session token budget exhausted: ${sessionBudgetSummary()}` })
          return 'context_exhausted'
        }

        // MODEL CONTROL — resolve the member policy at every generation
        // boundary. A parent/UI update never mutates an in-flight provider
        // request; it takes effect here, after the prior tool batch has been
        // persisted and before the next context is assembled.
        if (teamBlock && teamHooks?.modelFor) {
          const policy = teamHooks.modelFor(taskId)
          if (policy) {
            const nextReasoningEffort = policy.reasoningEffort ?? opts.reasoningEffort
            const reasoningChanged = nextReasoningEffort !== reasoningEffort
            const requestedNextModel = policy.model || undefined
            if (requestedNextModel !== effectiveModel || reasoningChanged) {
              await warmModelWithin(this.provider, requestedNextModel)
              const nextEffectiveModel = requestedNextModel ?? this.provider.activeModelInfo?.()?.id
              const modelChanged = nextEffectiveModel !== effectiveModel
              effectiveModel = nextEffectiveModel
              reasoningEffort = nextReasoningEffort
              if (modelChanged || reasoningChanged) {
                // The context window, output reserve, vision capability and tool
                // schemas all depend on the effective model/effort. Rebuild the
                // stable prompt and tool reserve together so the next request,
                // context meter and 85% compaction point agree.
                refreshTurnTools()
                stepToolTokens = turnTools.reserve
                ctx = await assemble()
                systemMessages = ctx.systemMessages
                messages = rebuildMessages()
                noVision = this.provider.modelVision(effectiveModel) === 'no'
                emitBreakdown()
                measureContext()
                if (ctx.compaction && ctx.compaction.compactedMessages > 0) {
                  this.releaseToolGroupsOnCompaction(memKey, isCollabMode)
                  refreshTurnTools()
                  this.announceCompaction(taskId, workspace, memKey, ctx, opts.sessionId)
                }
              }
            }
          }
        }

        steps++

        // LIVE: instructions that arrived while this run was working (a background
        // task steered by the voice assistant) join the conversation as a user
        // turn before the next model step. The durable history is balanced here
        // (the previous step's results turn has landed), so a worker's steer is
        // persisted like any other user turn and survives a rebuild.
        // TEAM: board messages addressed to this member since its last step join
        // the conversation the same way (persisted, so they survive a rebuild).
        if (teamHooks) {
          for (const note of teamHooks.takeInbox(taskId)) {
            const msg: ChatMessage = { role: 'user', content: note }
            messages.push(msg)
            liveHistoryTokens += estimateMessageTokens(msg)
            if (!opts.ephemeralPrompt) {
              const ref = this.persistTurn?.(taskId, msg)
              this.memory?.remember(memKey, msg, ref || undefined)
            }
          }
          // TEAM (LEAD): reports from the team this run launched. The team works
          // in the BACKGROUND while the orchestrator keeps working, so a report
          // that lands now joins THIS turn — the orchestrator reads it and acts
          // on it without the owner having to re-ask. The turn is persisted with
          // the `team-note` source, so a restart keeps the report in context.
          const leadUpdates = teamHooks.takeLeadInbox?.(taskId) ?? []
          for (const upd of leadUpdates) {
            const msg: ChatMessage = { role: 'user', content: upd.content }
            messages.push(msg)
            liveHistoryTokens += estimateMessageTokens(msg)
            if (!opts.ephemeralPrompt) {
              const ref = this.persistTurn?.(taskId, msg, TEAM_NOTE_SOURCE)
              this.memory?.remember(memKey, msg, ref || undefined)
            }
            this.emit({
              type: 'team_update',
              taskId,
              workspace,
              teamId: upd.teamId,
              title: upd.title,
              text: upd.content
            })
          }
          if (leadUpdates.length) teamHooks.markLeadDelivered?.(taskId, leadUpdates.map((u) => u.teamId))
        }
        if (live && this.liveHooks) {
          for (const note of this.liveHooks.takeGuidance(live)) {
            const steer: ChatMessage = { role: 'user', content: note }
            messages.push(steer)
            liveHistoryTokens += estimateMessageTokens(steer)
            if (!opts.ephemeralPrompt) {
              const ref = this.persistTurn?.(taskId, steer)
              this.memory?.remember(memKey, steer, ref || undefined)
            }
          }
          // The MAIN assistant holds a spoken conversation: a turn that keeps
          // calling tools keeps the owner waiting. After a few tool steps it is
          // reminded — once, in this run only — that work belongs in a task.
          if (live.role === 'main' && steps === MAIN_TOOL_STEP_NUDGE + 1) {
            const nudge: ChatMessage = {
              role: 'user',
              content:
                '[runtime note, not from the owner] You have spent several steps on tools in this turn while the owner ' +
                'waits. If more work is needed, delegate_task it now and answer the owner in a sentence.'
            }
            messages.push(nudge)
            liveHistoryTokens += estimateMessageTokens(nudge)
          }
        }

        // Non-privileged WhatsApp also sets preserveHistory at the wire
        // boundary. Other roles allow the provider's final fit-to-window pass.
        // MONOTONIC SEQUENTIAL HISTORY FOR PROMPT CACHING & CONTEXT CONTINUITY:
        // Never slice/drop history mid-turn on step >= 1. Dropping history down
        // to a 32k tail on step 1 caused input tokens to plunge (e.g. 50% → 20%),
        // invalidated provider KV prefix caches on every single step, and made
        // the model lose earlier session context mid-work. Context now grows
        // monotonically across steps until the real 85% compaction seam fires.
        const stepCallOpts: ProviderCallOptions = {
          ...(live?.role === 'worker' ? WORKER_CALL_OPTIONS : {}),
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(opts.requestMaxOutput ? { requestMaxOutput: true } : {}),
          cacheKey: memKey
        }
        const turn = await this.streamTurn(
          taskId,
          workspace,
          messages,
          signal,
          noVision,
          voiceTurn ? markFirstToken : undefined,
          !live && (ctx.compactPrompt || (trivialFresh && step === 0)),
          !live && ctx.minimalTools,
          this.activeGroupsFor(memKey, voiceTurn, live, Boolean(teamBlock)),
          toolAllowed,
          stepCallOpts,
          ownerPrivileged,
          codeMode
        )

        // --- Hardening: accumulate token usage for budget enforcement ---
        const freshInput = Math.max(0, turn.tokenUsage.input - turn.tokenUsage.cached)
        tokenBudget.add(freshInput, turn.tokenUsage.output)
        chargeSessionBudget(freshInput, turn.tokenUsage.output)
        if (turn.lastCallInput > 0) {
          this.lastInputByKey.set(memKey, turn.lastCallInput)
          this.ledger.observe(memKey, {
            realInput: turn.lastCallInput,
            estimatedSent: turn.sentTokens,
            ...(turn.model ? { model: turn.model } : {}),
            estimated: turn.usageEstimated,
            upstreamTruncated: turn.upstreamTruncated,
            hasImages: turn.sentImages
          })
          // Sync calibrated context_state to renderer immediately after observing
          // real provider input tokens so the frontend meter matches backend state
          // on every single step (never lagging behind compaction).
          stepToolTokens = turn.toolTokens
          measureContext()
        } else {
          stepToolTokens = turn.toolTokens
        }

        if (turn.errored) {
          errors.push({ tool: '', message: turn.errorMessage || 'provider stream error' })
          // streamTurn ALREADY emitted the provider's real `error` event (its
          // `case 'error'` both sets `errored` and emits) — the actionable
          // message ("No model selected…", "No API key…", or the network detail)
          // that the UI renders and the Telegram/WhatsApp bridges relay. Emitting
          // a second generic "did not respond (network error)" here duplicated the
          // toast/timeline row and mislabeled config errors as network faults, so
          // it's intentionally omitted. Classify the error for the terminal
          // reason: a rate-limit/quota message → `rate_limited`; else `model_error`.
          providerRetriesExhausted = turn.errorRetriesExhausted === true
          return classifyProviderError(turn.errorMessage, turn.errorKind)
        }
        if (signal.aborted) return 'cancelled'

        // --- GUARD AGAINST MODEL SUBSTITUTION ---
        // A gateway (e.g. OpenCode via 9router) might substitute the requested
        // model with a different model under load or on free tiers. The substitute
        // model answers on a severed or different context.
        // DO NOT accept the response from a different model!
        const expectedModel = turn.requestedModel || this.provider.activeModelInfo?.()?.id
        const actualModel = turn.servedModel || turn.model
        const isSwapped = Boolean(expectedModel && actualModel && !sameModelId(expectedModel, actualModel))

        if (isSwapped) {
          log.warn('Orchestrator: response from substituted model rejected', {
            requested: expectedModel,
            served: actualModel,
            step
          })
          if (modelSwapRetries < MAX_MODEL_SWAP_RETRIES) {
            modelSwapRetries++
            this.emit({
              type: 'notice',
              taskId,
              workspace,
              text: `Rejected response from substituted model (${actualModel} instead of requested ${expectedModel}) to protect task context. Resending request to ${expectedModel} (${modelSwapRetries}/${MAX_MODEL_SWAP_RETRIES})…`,
              level: 'warn'
            })
            await orchestratorSleep(1000, signal)
            step--
            steps--
            continue
          }
          this.emit({
            type: 'error',
            taskId,
            workspace,
            message: `The provider repeatedly substituted requested model ${expectedModel} with ${actualModel}. The response was rejected to prevent task and context corruption.`
          })
          errors.push({ tool: '', message: `model substitution rejected (${actualModel})` })
          return 'error'
        }

        // Parse each tool input once and reuse it for both the recorded
        // tool_use block and the actual execution, so history and reality match.
        const calls = turn.toolCalls.map((c) => ({
          id: c.id,
          name: (typeof this.tools.resolve === 'function' ? this.tools.resolve(c.name) : undefined) ?? c.name,
          input: parseInput(c.inputJson)
        }))

        // Record the assistant turn with proper tool_use content blocks (not a
        // synthesized text string) — this is the real Anthropic tool protocol
        // and is what keeps tool-calling models from stalling mid-task.
        const assistantTurn: ChatMessage = {
          role: 'assistant',
          content: turn.text,
          toolUses: calls.length > 0 ? calls : undefined,
          // Carry the turn's reasoning so the NEXT request (with the tool result)
          // can replay the thinking block a proxy-fronted thinking model requires.
          ...(turn.reasoning ? { reasoning: turn.reasoning } : {})
        }
        messages.push(assistantTurn)
        liveHistoryTokens += estimateMessageTokens(assistantTurn)

        // Persist the assistant turn — INCLUDING which tools it called — into
        // memory so a later short follow-up ("continue") can reconstruct exactly
        // what the agent decided and did.
        //
        // EXCEPTION: an ephemeralPrompt turn (e.g. the island's spoken welcome
        // cue) has NO corresponding user message in memory/session — ChatService
        // deliberately skipped remembering it because it's an internal cue, not
        // something the user said. Persisting the assistant's reply here would
        // leave an asymmetric history that compounds on every minimize/restore
        // cycle. Keep the reply in THIS run's `messages` (so the rest of the
        // ReAct loop still sees it) but never write it durably.
        if (!opts.ephemeralPrompt && (turn.text.trim() || (assistantTurn.toolUses?.length ?? 0) > 0)) {
          // Persist the assistant turn — with its tool_use blocks — to the
          // session transcript so the trail survives a restart (not just the
          // narration), then mirror it into memory carrying its row id.
          const assistantRef = this.persistTurn?.(taskId, assistantTurn)
          this.memory?.remember(memKey, assistantTurn, assistantRef || undefined)
          // The persistent context just grew by this turn — re-measure.
          measureContext()
          // From here until the results turn is persisted, the durable history is
          // UNBALANCED. Record what is owed so any exit path can settle it.
          if (calls.length > 0) {
            unsealed = {
              calls: calls.map((c) => ({ id: c.id, name: c.name })),
              note: 'the run stopped first',
              // No batch yet — nothing has run, so every seal row would (correctly)
              // read "did not complete" until the slots below are attached.
              results: null
            }
          }
        }

        // No tool calls -> the model is either DONE or STALLED.
        if (calls.length === 0) {
          // The discriminator is VISIBLE TEXT, not the step index. A genuine
          // completion always carries a final answer (`turn.text`). A turn that
          // called no tool AND produced no visible text is NOT a completion — it
          // is a stalled/empty generation:
          //   • an intermittent empty completion from the provider/proxy (seen
          //     in the trace as toolCalls=0, textChars=0, sometimes no usage), or
          //   • a thinking model that emitted only a thinking block and stopped.
          // The old guard only caught this on step 0, so every LATER empty turn
          // fell through to `end_turn` and silently ended the task mid-work —
          // the recurring "auto-stopped mid-work" symptom. Because these empties
          // are transient (interleaved with many successful tool turns), we
          // re-request the SAME step in place a bounded number of times; the blip
          // clears and the run continues. Only a PERSISTENT empty escalates.
          const producedVisibleAnswer = turn.text.trim().length > 0
          if (!producedVisibleAnswer && !turn.errored) {
            // Undo the empty assistant turn we just appended so the retry (and
            // any downstream rebuild) re-sends a CLEAN history. It was never
            // written to durable memory — that write is gated on text/tools — so
            // only this run's in-memory array holds it.
            if (messages[messages.length - 1] === assistantTurn) {
              messages.pop()
              liveHistoryTokens = Math.max(0, liveHistoryTokens - estimateMessageTokens(assistantTurn))
            }

            if (emptyTurnRetries < MAX_EMPTY_TURN_RETRIES) {
              emptyTurnRetries++
              log.warn('empty/stalled model turn — retrying in place', {
                taskId,
                workspace,
                step,
                attempt: emptyTurnRetries,
                of: MAX_EMPTY_TURN_RETRIES
              })
              this.emit({
                type: 'notice',
                taskId,
                workspace,
                text: `The model returned an empty response — retrying (${emptyTurnRetries}/${MAX_EMPTY_TURN_RETRIES})…`,
                level: 'warn'
              })
              // Short, cancellable backoff. A no-op turn must not consume a step
              // from the runaway ceiling, so step back one before `continue`.
              // `steps` (the run's PRODUCTIVE step count — the Live main nudge
              // and the episode record key off it) is stepped back with it.
              if (!(await orchestratorSleep(EMPTY_TURN_RETRY_BACKOFF_MS, signal))) return 'cancelled'
              step--
              steps--
              continue
            }

            // Still empty after the in-place retries — the provider/proxy is
            // PERSISTENTLY dropping the reply (or hard-rejecting the request
            // shape). Stop with a clear, actionable error instead of reporting a
            // false completion (`end_turn`) or spinning further: the retries
            // already gave a transient blip ample chance to clear.
            this.emit({
              type: 'error',
              taskId,
              workspace,
              message:
                `The model returned an empty response ${MAX_EMPTY_TURN_RETRIES + 1} times in a row — ` +
                'no text and no tool call. The provider or proxy is dropping the reply or rejecting the ' +
                'request. Try again or switch model in Settings.'
            })
            errors.push({ tool: '', message: 'empty model response' })
            return 'error'
          }
          if (turn.upstreamTruncated && !truncationAnchorRetried && step === 0 && !opts.ephemeralPrompt && cleanPrompt.length > 10) {
            truncationAnchorRetried = true
            log.warn('model answered without tools on an upstream-truncated turn — re-anchoring owner prompt', { taskId, prompt: cleanPrompt })
            const anchorMsg: ChatMessage = {
              role: 'user',
              content: `(Context note: earlier turns of this conversation were truncated upstream by the provider. The active request you are executing from the owner is: "${cleanPrompt.slice(0, 1500)}". Continue this task from where you left off, do not conclude prematurely.)`
            }
            messages.push(anchorMsg)
            liveHistoryTokens += estimateMessageTokens(anchorMsg)
            this.emit({
              type: 'notice',
              taskId,
              workspace,
              text: 'Re-stating active task to model due to upstream context truncation…',
              level: 'warn'
            })
            continue
          }
          // A real final answer (visible text) with no further tools — done.
          return 'end_turn'
        }

        // A productive turn (tool calls) clears the empty-streak guard, so the
        // in-place retry budget always applies to CONSECUTIVE stalls only.
        emptyTurnRetries = 0
        modelSwapRetries = 0

        // This turn's usage has now landed. If it blew the cap, stop BEFORE
        // executing the turn's tools (which may be expensive/destructive) —
        // the loop-top check alone would still run this turn's whole tool batch.
        // Like the loop-top check, this is a token/context-budget stop ->
        // `context_exhausted`, not the step-count runaway limit.
        if (tokenBudget.exceeded) {
          this.emit({
            type: 'notice',
            taskId,
            workspace,
            text: `Token budget exceeded (${tokenBudget.summary}). Stopping before tool execution.`,
            level: 'warn'
          })
          errors.push({ tool: '', message: `token budget exceeded: ${tokenBudget.summary}` })
          if (unsealed) unsealed.note = `the token budget was exhausted (${tokenBudget.summary})`
          return 'context_exhausted'
        }

        // Session budget, pre-tool check: the turn just charged may have spent
        // the session — stop BEFORE executing its tools, same as above.
        if (sessionBudgetExceeded()) {
          this.emit({
            type: 'notice',
            taskId,
            workspace,
            text: `Session token budget exhausted (${sessionBudgetSummary()}). Stopping before tool execution.`,
            level: 'warn'
          })
          errors.push({ tool: '', message: `session token budget exhausted: ${sessionBudgetSummary()}` })
          if (unsealed) unsealed.note = `the session token budget was exhausted (${sessionBudgetSummary()})`
          return 'context_exhausted'
        }

        // Execute each requested tool, pairing every result back to its call by
        // tool_use id. Consecutive PARALLEL-SAFE reads (read_file, grep, web,
        // artifact reads) run CONCURRENTLY; mutations, approval-gated tools, and
        // shared-singleton tools (browser/desktop) run serially in place. We
        // never reorder across a non-parallel call, so a read after a write
        // still observes the write.
        const toolResults: ToolResultPayload[] = new Array<ToolResultPayload>(calls.length)
        // Hand the seal the LIVE slots (same array, filled in place by `execCall`)
        // so an abort/crash between here and the results persist can report each
        // call's REAL outcome instead of claiming the whole batch never ran.
        if (unsealed) unsealed.results = toolResults
        // The loop guard's verdict for each call, so its RESULT can be reported
        // back once it has run (see LoopDetector: repetition is judged by progress).
        const loopVerdicts: (LoopVerdict | undefined)[] = new Array<LoopVerdict | undefined>(calls.length)

        // Per-call executor — runs the tool, records episode telemetry, redacts
        // + size-caps the result, emits frames, and writes its ordered slot.
        const execCall = async (idx: number, call: (typeof calls)[number]): Promise<void> => {
          for (const key of PATH_ARG_KEYS) {
            const v = call.input[key]
            if (typeof v === 'string' && v.trim()) pushUnique(filesTouched, v.trim())
            else if (Array.isArray(v)) {
              for (const item of v) if (typeof item === 'string' && item.trim()) pushUnique(filesTouched, item.trim())
            }
          }
          // `edit_many` carries its file set as `edits: [{path, …}]` rather
          // than plain path strings — harvest each entry so batched edits join
          // the episode's filesTouched trail like single-file edits do.
          if (call.name === 'edit_many' && Array.isArray(call.input['edits'])) {
            for (const e of call.input['edits'] as unknown[]) {
              const p = (e as Record<string, unknown> | null)?.['path']
              if (typeof p === 'string' && p.trim()) pushUnique(filesTouched, p.trim())
            }
          }
          let result: ToolResult
          try {
            result = await this.handleToolCall(taskId, workspace, call, signal, memKey, live, toolAllowed, opts.ownerRelay, voiceTurn, steps, opts.sessionId, turn.catalog)
          } catch (err) {
            result = { text: `Tool ${call.name} threw: ${errorMessage(err)}`, isError: true }
          }
          // Settle with the dedup marker STRIPPED: a dedup hit's text carries
          // the "[cached result from step N]" line, which would fingerprint
          // differently from the original execution's result and read to the
          // detector as progress — delaying the loop guard by one repetition.
          // Stripped, the hit fingerprints byte-identically to the original,
          // so the detector judges it exactly like a re-execution returning
          // the same result (no progress), and a real loop is caught at the
          // same threshold as without dedup.
          loopVerdicts[idx]?.settle(stripDedupMarker(result.text), result.isError === true)
          // OBSERVE-BEFORE-ASSERT at the loop seam (probe 2 — effectObserved).
          // The registry already enforced each tool's `readBack`; this is the
          // second half: success is only RECORDED when the run is still alive
          // to observe it. A tool that ignores the abort signal can return
          // success text AFTER the task was cancelled — recording that as the
          // tool_result would assert an effect into a dead run's history, and
          // the auto-resume rebuild would then replay it as established fact.
          // An aborted execution records an aborted error instead, so the trail
          // says what actually happened (interrupted, effect unknown) rather
          // than inventing a success nobody observed.
          const effectObserved = !signal.aborted
          if (!effectObserved) {
            errors.push({ tool: call.name, message: 'cancelled mid-execution (effect unobserved)' })
            // Leave toolResults[idx] unset so sealToolUses emits the clean "did not complete" branch
            // instead of wrapping it inside "already produced this result".
            return
          }
          if (result.isError) {
            errors.push({ tool: call.name, message: truncateErr(result.text) })
            // Surface this failure globally too, in addition to the inline
            // tool_result row `handleToolCall` already emitted. `execCall` is the
            // single dispatch point for the common cases (unknown-tool /
            // malformed-JSON / denied / aborted / execute-returned-error / thrown
            // tool), so exactly one `tool:failed` is emitted per surfaced failure.
            // A BACKGROUND task's failures stay in its own event log: the owner is
            // not looking at the worker, and a toast per failed step is noise.
            if (live?.role !== 'worker') this.emitToolFailed(taskId, workspace, call.id, call.name, result.text)
          }
          // Redact secret-shaped substrings, then cap the size that enters the
          // LIVE context so one huge read can't bloat every subsequent turn.
          const safeText = capLiveResult(redactSecretsInText(result.text))
          toolResults[idx] = {
            toolUseId: call.id, content: safeText, isError: result.isError, images: result.images,
            ...(result.execution ? { execution: result.execution } : {}),
            ...(result.media?.length ? { media: result.media } : {}),
            ...(result.diffs?.length ? { diffs: result.diffs.map(d => ({ ...d })) } : {})
          }
          if (result.images?.length) {
            // Retain the newest frame for this scope so a later rebuild (auto-resume
            // after context exhaustion, or a follow-up task on the same scope) can
            // re-attach it — durable memory intentionally has no images. BrowserOS
            // paints its OWN live mirror via `browser:frame`, and MCP computer-use
            // screenshots ride in the tool_result, so no `agent:event` frame is
            // emitted from here.
            this.retainFrame(memKey, { toolUseId: call.id, images: result.images })
          }
        }

        // Pre-pass (order-preserving): size + loop checks. A call that fails a
        // pre-check gets its error payload now and is NOT executed.
        const pending: number[] = []
        for (let i = 0; i < calls.length; i++) {
          const call = calls[i]
          if (!call) continue
          toolsUsed.add(call.name)
          // Keep an actively-used group warm so idle-expiry never unloads a
          // capability the agent is still working with.
          this.noteToolGroupUse(memKey, call.name)
          const safeCallInput = call.input && typeof call.input === 'object' ? call.input : {}
          const inputJson = JSON.stringify(safeCallInput)
          if (Buffer.byteLength(inputJson, 'utf8') > MAX_TOOL_INPUT_BYTES) {
            const text = `Tool ${call.name}: input exceeds maximum size (${MAX_TOOL_INPUT_BYTES} bytes). Provide smaller arguments.`
            this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
            toolResults[i] = { toolUseId: call.id, content: text, isError: true }
            errors.push({ tool: call.name, message: 'input size exceeded' })
            // Rejected in the pre-pass — the inline tool_result above is emitted
            // WITHOUT going through `execCall`, so surface it globally here too
            // (one `tool:failed` for this failed call).
            this.emitToolFailed(taskId, workspace, call.id, call.name, text)
            continue
          }
          const verdict = loopDetector.check(call.name, inputJson)
          loopVerdicts[i] = verdict
          const looped = verdict.looped
          // A HARD-ISOLATED workspace never gets the Full-Access loop bypass: it
          // is driven by a third party, so "the owner is driving in unrestricted
          // mode" is false by construction. This site trusted the predicate,
          // which used to return true for whatsapp — meaning an external contact
          // could keep a repeating tool call running against only the step
          // ceiling. Defense in depth alongside the predicate's own exclusion.
          // MALFORMED ARGUMENTS ARE NEVER "the owner driving". The Full-Access
          // bypass below exists so an owner working in unrestricted mode is not
          // blocked for legitimately repeating a call — but a call whose argument
          // JSON did not even parse cannot be legitimate, and exempting it turned a
          // parse-error retry into an UNBOUNDED loop (the step ceiling is the only
          // other bound, and it is configurable up to hundreds of millions). The
          // loop guard therefore always applies to a malformed call.
          const malformedArgs = safeCallInput[PARSE_ERROR_KEY] === true
          const convId = memKey.includes('#') ? memKey.slice(memKey.indexOf('#') + 1) : ''
          const isWaMaster = workspace === 'whatsapp' && isMasterConversation(convId)
          const fullAccess =
            !malformedArgs && (!isHardIsolatedWorkspace(workspace) || isWaMaster) && (isWaMaster || (this.isFullAccess?.(workspace) ?? false))
          if (looped && fullAccess) {
            // Full Access = the owner is driving in unrestricted mode. Never
            // block — just log for observability and let the call run. The
            // per-task step ceiling still bounds a genuinely runaway loop.
            log.warn(`loop detected but Full Access is on — not blocking ${call.name} (ws=${workspace})`)
          } else if (looped) {
            const text = loopRefusalText(call.name, verdict)
            this.emit({
              type: 'notice',
              taskId,
              workspace,
              text:
                verdict.reason === 'no_progress'
                  ? `Loop guard: ${call.name} kept returning the same result — asked the agent to wait or change approach`
                  : `Loop detected: ${call.name} called repeatedly with same args`,
              level: 'warn'
            })
            this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
            toolResults[i] = { toolUseId: call.id, content: text, isError: true }
            errors.push({ tool: call.name, message: 'loop detected' })
            // Rejected in the pre-pass — the inline tool_result above is emitted
            // WITHOUT going through `execCall`, so surface it globally here too
            // (one `tool:failed` for this failed call).
            this.emitToolFailed(taskId, workspace, call.id, call.name, text)
            continue
          }
          pending.push(i)
        }

        // Execute pending calls in order, batching consecutive parallel-safe reads.
        const canParallel = (idx: number): boolean => {
          const c = calls[idx]
          return !!c && isParallelSafeAware(this.tools) && this.tools.isParallelSafe(c.name)
        }
        let pi = 0
        while (pi < pending.length) {
          if (signal.aborted) {
            if (unsealed) unsealed.note = 'the turn was cancelled mid-batch'
            return 'cancelled'
          }
          const idx = pending[pi]
          if (idx === undefined) {
            pi++
            continue
          }
          if (canParallel(idx)) {
            const batch: number[] = []
            while (pi < pending.length) {
              const nextIdx = pending[pi]
              if (nextIdx === undefined || !canParallel(nextIdx)) break
              batch.push(nextIdx)
              pi++
            }
            await Promise.all(
              batch.map((bi) => {
                const c = calls[bi]
                return c ? execCall(bi, c) : Promise.resolve()
              })
            )
          } else {
            const c = calls[idx]
            if (c) await execCall(idx, c)
            pi++
          }
        }
        // Backfill any slot left unfilled (defensive) so the tool_result array
        // stays 1:1 with the tool_use blocks the API requires.
        for (let i = 0; i < calls.length; i++) {
          const c = calls[i]
          if (c && !toolResults[i]) toolResults[i] = { toolUseId: c.id, content: '(no result)', isError: true }
        }

        // Feed tool results back as a user turn with tool_result blocks for the
        // next reasoning step. Screenshots ride along inside the tool_result so
        // vision models can "see" and decide the next action (UI-TARS loop).
        const resultsTurn: ChatMessage = { role: 'user', content: '', toolResults }
        messages.push(resultsTurn)
        liveHistoryTokens += estimateMessageTokens(resultsTurn)
        // Persist a COMPACT copy of the results (truncated text, images dropped)
        // so the OUTCOME of each step survives into the next turn — the agent
        // remembers what it found, not just what it tried — without bloating
        // memory. The live task keeps full-fidelity results in `messages`.
        const compact = compactToolResults(resultsTurn)
        // If the task was cancelled/superseded while the tool batch ran, do NOT
        // write its results into the shared session memory + transcript — a
        // superseded turn must not corrupt the ordering of the turn that
        // replaced it. The `finally` still seals the tool_use turn with an
        // "interrupted" result, which is what keeps the history balanced without
        // writing the superseded turn's actual output.
        if (signal.aborted) {
          if (unsealed) unsealed.note = 'the turn was cancelled or superseded'
          return 'cancelled'
        }
        // Same exception as the assistant turn above: an ephemeralPrompt run
        // (e.g. the island welcome's `say` tool_result) has no matching user
        // turn in durable memory, so persisting it would leave an orphaned
        // tool_result block that corrupts the next real turn's history shape.
        if (!opts.ephemeralPrompt) {
          // The debt is settled by the REAL results — nothing left to seal.
          unsealed = null
          // Mirror the compact results into the session transcript (with the
          // trail in `meta`) so a restart can rehydrate the exact
          // tool_use/tool_result sequence and the agent can truly continue
          // where it left off — then into memory, carrying the row id.
          const resultsRef = this.persistTurn?.(taskId, compact)
          this.memory?.remember(memKey, compact, resultsRef || undefined)

          // ── MID-RUN COMPACTION ─────────────────────────────────────────────
          // The threshold used to be checked ONLY at the start of a turn, so one
          // long run (hundreds of tool steps on a single prompt) sailed past 85%
          // and on toward the window, until the wire started trimming silently or
          // the provider rejected the request. The durable history is balanced
          // right here (the results turn just landed), so this is the one safe
          // point to fold: same pipeline as a turn-start compaction — fold, await
          // the LLM summary, re-compose the system prompt with the new digest —
          // then the request is rebuilt from the compacted memory.
          const state = measureContext()
          if (
            !voiceTurn &&
            this.memory &&
            state.contextTokens >= Math.max(state.compactionThreshold, midRunFloor)
          ) {
            await recompact('mid_run')
            if (signal.aborted) return 'cancelled'
          } else if (
            this.memory &&
            turn.lastCallInput > 0 &&
            ctx.usableContext > 0 &&
            turn.lastCallInput >= ctx.usableContext * TRANSIENT_REBUILD_RATIO
          ) {
            // The PERSISTENT context is fine, but this run's in-flight request is
            // carrying so much one-off payload (full tool outputs, screenshots)
            // that the next step would not fit. Rebuilding from durable memory
            // drops exactly those transients (memory holds the compact copies) —
            // no history is folded, nothing is lost that a restart would keep.
            log.info('in-flight request near capacity — rebuilding from durable memory', {
              taskId,
              workspace,
              lastInput: turn.lastCallInput,
              usable: ctx.usableContext
            })
            messages = rebuildMessages()
          }
        }
      }

      // Genuine step-count runaway limit (the loop ran its full budget without
      // the model finishing) — this stays `max_steps`, distinct from the
      // token/context-budget stops above.
      //
      // SAY SO. Hitting the ceiling means the run was CUT OFF mid-task, but it
      // emitted nothing at all — the transcript simply stopped, indistinguishable
      // from the agent deciding it was finished. The reason reaches the done event,
      // but nothing in the timeline told the user their task is incomplete or that
      // the limit is theirs to raise.
      this.emit({
        type: 'notice',
        taskId,
        workspace,
        text:
          `Stopped after the maximum of ${maxSteps} steps — the task is INCOMPLETE. ` +
          // There is no step-limit control in the Settings UI any more (the
          // Limits tab was removed), so name the actual key.
          'Ask the agent to continue, or raise limits.maxSteps in settings.json (up to 10000).',
        level: 'warn'
      })
      return 'max_steps'
    } catch (err) {
      // An unexpected throw in the run loop (e.g. the provider stream threw
      // instead of yielding an `error` event) is a crash, not a graceful stop.
      this.emit({ type: 'error', taskId, workspace, message: errorMessage(err) })
      errors.push({ tool: '', message: errorMessage(err) })
      if (unsealed) unsealed.note = `the run crashed: ${errorMessage(err)}`
      return 'crashed'
      } finally {
        // EVERY exit from the loop passes through here, which is the point: the
        // set of early returns is large and grows, so balancing the history at
        // each one individually is a guarantee that decays. This makes it
        // structural.
        sealToolUses()
      }
    }

    // ── Automatic recovery from an abnormal stop ─────────────────────────────
    // Drive the ReAct loop; on a RECOVERABLE abnormal stop, re-enter it up to
    // `maxResume` times, preserving progress. A context-exhaustion stop first
    // compacts the durable window and REBUILDS the request so the resumed
    // attempt fits; other transient stops just retry after a short backoff. Each
    // resume attempt — and the final give-up — is surfaced as a notice so a
    // stop/retry is never silent.
    const maxResume = this.getLimits?.().autoResumeMax ?? DEFAULT_AUTO_RESUME
    let reason = await runReactLoop()
    let resumeAttempt = 0
    while (isRecoverableAbnormalStop(reason) && resumeAttempt < maxResume && !signal.aborted) {
      // The provider layer already retried this failure with backoff until its
      // attempts or budget ran out. Resuming would send the same request into
      // the same failing endpoint and run that whole ladder again. Before this
      // check, a dead endpoint took (autoResumeMax + 1) full retry budgets to
      // surface as a failure.
      // (Not for a context overflow: the retried request was the SAME oversized
      // one; the resume below compacts first, so it sends a different request.)
      if (providerRetriesExhausted && reason !== 'context_exhausted') {
        this.emit({
          type: 'notice',
          taskId,
          workspace,
          text: 'Not auto-resuming: the provider was already retried and is still failing. Send the message again once it is reachable.',
          level: 'warn'
        })
        break
      }
      // An exhausted TOKEN budget is not recoverable by resuming: the ceiling is
      // now per-task (3.3), so a resume would re-enter the loop, hit the same
      // check on its first step and return immediately — burning the whole resume
      // allowance to accomplish nothing. Compaction shrinks the request, not the
      // amount already spent. Stop honestly instead.
      if (tokenBudget.exceeded) {
        this.emit({
          type: 'notice',
          taskId,
          workspace,
          text: `Not auto-resuming: the task's token budget is spent (${tokenBudget.summary}).`,
          level: 'warn'
        })
        break
      }
      // Same for the SESSION budget: a resume re-enters the same session, whose
      // spent total did not shrink — it would hit the loop-top session check
      // on its first step and return immediately. A new run in this session is
      // refused outright (the early gate in run()); only a new session, or a
      // raised limits.sessionTokenBudget, un-blocks it.
      if (sessionBudgetExceeded()) {
        this.emit({
          type: 'notice',
          taskId,
          workspace,
          text: `Not auto-resuming: the session's token budget is spent (${sessionBudgetSummary()}).`,
          level: 'warn'
        })
        break
      }
      resumeAttempt++
      // Re-derive the request from durable memory before every recoverable
      // resume — not just context-exhaustion. Two distinct reasons:
      //   • context_exhausted additionally COMPACTS the durable window first, so
      //     the resumed request is smaller and actually fits.
      //   • ANY abnormal stop can leave the in-memory `messages` UNBALANCED: the
      //     loop's `finally` seals an owed tool_result into durable memory but not
      //     into this closure array, so a crash mid-tool-batch leaves `messages`
      //     ending on a dangling assistant tool_use. Reusing it would let
      //     `normalizeConvo` drop that tool_use, and the model — with no record it
      //     ran the tool — could repeat a side-effecting call (write_file /
      //     run_command / send_message). The seal already wrote the truth to
      //     memory; rebuilding from it is what carries that truth into the resume.
      // Guarded on `this.memory`: without it `rebuildMessages()` collapses to just
      // the prompt (memory holds the progress), so a memory-less run keeps reusing
      // `messages` — its only record — exactly as before.
      if (this.memory) {
        // A context overflow goes through the SAME compaction pipeline as every
        // other cycle (fold + LLM summary + notice + report + fresh system prompt +
        // ledger), with a halved carryover. It used to compact to half the budget
        // with no summary, no notice and the STALE system prompt — the turns it
        // folded ended up in neither the request nor the model's view of the digest.
        if (reason === 'context_exhausted') await recompact('context_exhausted')
        else messages = rebuildMessages()
      }
      // Guard the rebuilt request before handing it to the retry. If folding or
      // an unbalanced history dropped the original turn, restore it as the tail
      // user message instead of letting the retry act on partial state.
      if (!intentPreservedAcrossRetry(messages)) {
        log.warn('rebuilt request lost the original turn intent; restoring before retry', { taskId, workspace })
        messages = [...messages, { role: 'user', content: originalIntent }]
        this.emit({
          type: 'notice',
          taskId,
          workspace,
          text: 'Restored the original request before retry — the rebuilt context had lost it.',
          level: 'warn'
        })
      }
      this.emit({
        type: 'notice',
        taskId,
        workspace,
        text: `Recovering after ${humanReason(reason)} — auto-resuming (${resumeAttempt}/${maxResume})…`,
        level: 'warn'
      })
      if (!(await orchestratorSleep(AUTO_RESUME_BACKOFF_MS, signal))) { reason = 'cancelled'; break }
      reason = await runReactLoop()
    }
    // Give-up notice: the resume budget is spent but the task is still stopping
    // abnormally — report it rather than stopping silently.
    if (isRecoverableAbnormalStop(reason) && resumeAttempt >= maxResume) {
      this.emit({
        type: 'notice',
        taskId,
        workspace,
        text: `Stopped after ${maxResume} automatic recovery attempt(s) — ${humanReason(reason)}.`,
        level: 'warn'
      })
    }
    return doneWith(reason)
  }

  /** Stream one assistant turn, forwarding text and assembling tool calls. */
  private async streamTurn(
    taskId: string,
    workspace: WorkspaceId,
    messages: ChatMessage[],
    signal: AbortSignal,
    noVision = false,
    /** Fired once on the first streamed text token (voice turns only) so the
     *  run can log time-to-first-token. Optional; undefined for typed turns. */
    onFirstToken?: () => void,
    /** When true (a trivial fresh first turn), offer ONLY the lightweight core
     *  tool set instead of the full catalog — the tool half of the token-bloat
     *  fix. Defaults false so every other turn is unaffected. */
    coreToolsOnly = false,
    /** When true (a very small model window), narrow further than `coreToolsOnly`
     *  to {@link MINIMAL_TOOL_NAMES} — files, shell, search, and `load_tools`. */
    minimalTools = false,
    /** Lazy tool groups activated for this conversation. Undefined ⇒ full catalog
     *  (tests / direct callers enumerating the catalog only — no production run
     *  passes undefined; see activeGroupsFor). A set ⇒ CORE tools plus only the
     *  activated groups. */
    activeGroups?: ReadonlySet<string>,
    /** The run's tool gate (live role policy; hides live-only tools elsewhere). */
    toolAllowed?: (name: string) => boolean,
    /** Per-call provider options (a background task's `patience`). Omitted ⇒ defaults. */
    callOpts?: ProviderCallOptions,
    ownerPrivileged = false,
    /** Code Mode: blanket `mcp` never floods this step's catalog (see offeredToolDefs). */
    codeMode = false
  ): Promise<{
    text: string
    reasoning: string
    toolCalls: PendingToolCall[]
    catalog?: TurnCatalog
    errored: boolean
    errorMessage?: string
    errorKind?: ProviderErrorKind
    errorRetriesExhausted?: boolean
    tokenUsage: { input: number; output: number; cached: number }
    /** Input tokens of the LAST usage report this step (the latest request). */
    lastCallInput: number
    /** That report was a local fallback estimate, not a provider measurement. */
    usageEstimated: boolean
    /** Model the provider reported for the latest request. */
    model?: string
    /** Local estimate of exactly what this step sent (messages + tool schemas). */
    sentTokens: number
    /** The request carried image content (calibration skips such calls). */
    sentImages: boolean
    /** Local estimate of the tool schemas this step sent. */
    toolTokens: number
    /** True when upstream provider truncated context. */
    upstreamTruncated?: boolean
    requestedModel?: string
    servedModel?: string
    dropPercent?: number
  }> {
    // The step's catalog, through the same projection the pre-assembly reserve
    // used (see offeredToolDefs). Tier: a very small window narrows harder than a
    // trivial fresh greeting does, so it is checked first and wins when both
    // apply; either way any explicitly-activated group survives (applyToolTier).
    const tier = minimalTools ? MINIMAL_TOOL_NAMES : coreToolsOnly ? CORE_TOOL_NAMES : null
    const toolDefs = this.offeredToolDefs(workspace, activeGroups, { noVision, tier, allow: toolAllowed, ownerPrivileged, codeMode })
    const catalog: TurnCatalog = {
      revision: this.tools.catalogRevision?.(),
      offered: new Set(toolDefs.map(toolName)),
      batchOffered: toolDefs.includes(batchDefinition),
      codeMode
    }
    if (tier) {
      log.debug(minimalTools ? 'small model window — minimal tools (+ any active group)' : 'trivial/compact turn — core tools (+ any active group)', {
        taskId,
        workspace,
        tools: toolDefs.length
      })
    }
    const pending: PendingToolCall[] = []
    /**
     * Set when a `tool_input` delta arrived that could NOT be attributed to a
     * specific pending call (no `toolId`, and more than one call open).
     *
     * Recorded rather than guessed at: attributing it to the newest pending call is
     * how one parallel call's arguments used to end up on another. The turn reports
     * the condition once, so a provider adapter that omits ids under parallel tool
     * use is diagnosable instead of producing intermittently wrong tool calls.
     */
    let invalidToolStream: string | undefined
    // Live-artifact cursors keyed by tool-call id: when the model calls the
    // `render_document` tool, its streamed input is mirrored to a dedicated dock
    // pane AS IT IS TYPED (Canvas-style). Contained entirely to that one tool —
    // narration text streaming is untouched.
    const artifactStates = new Map<string, ArtifactStreamState>()
    let text = ''
    // Accumulate the model's streamed reasoning/thinking so it can be REPLAYED on
    // the assistant turn (see assistantTurn below): extended-thinking models
    // behind an OpenAI→Anthropic proxy reject a follow-up tool turn whose thinking
    // block is missing. Separate from `text` (which is the visible reply).
    let reasoning = ''
    let errored = false
    // First provider stream `error` message this turn, kept so the run loop can
    // classify the stop reason (rate_limited vs model_error). Distinct from the
    // module-level `errorMessage(err)` helper.
    let streamErrorMessage: string | undefined
    // Typed classification of the first stream error, decided at the provider
    // source from the real HTTP status — the reliable signal the run loop uses to
    // pick the stop reason (falls back to message parsing when absent).
    let streamErrorKind: ProviderErrorKind | undefined
    // The provider already retried the failed request and gave up (see
    // ProviderStreamEvent.retriesExhausted). Decides whether auto-resume may
    // run the retry ladder again.
    let streamErrorExhausted = false
    const tokenUsage = { input: 0, output: 0, cached: 0 }
    // What THIS request carries, by the same local estimator the ledger uses —
    // the denominator of the calibration sample this step yields.
    const toolTokens = estimateToolTokens(toolDefs)
    const sentTokens = messages.reduce((n, m) => n + estimateMessageTokens(m), 0) + toolTokens
    const sentImages = messages.some(
      (m) => (m.images?.length ?? 0) > 0 || Boolean(m.toolResults?.some((r) => (r.images?.length ?? 0) > 0))
    )
    let lastCallInput = 0
    let usageEstimated = false
    let usageModel: string | undefined
    let upstreamTruncated = false

    // WHATSAPP COMPACTION-ONLY CONTEXT: a non-privileged WhatsApp run tells
    // the provider layer (via the call options) never to shrink its context
    // at the wire — `preserveHistory` refuses the fitter's oldest-turn drop
    // (the overflow/compaction path handles an oversized request instead) and
    // `keepAllImages` keeps the live turn's media. The owner-privileged
    // wa-master is an owner turn and keeps the historical wire behaviour.
    const labeledOpts: ProviderCallOptions = {
      ...callOpts,
      workspace,
      taskId,
      ...(workspace === 'whatsapp' && !ownerPrivileged
        ? { preserveHistory: true, keepAllImages: true }
        : {})
    }
    let requestedModel: string | undefined = labeledOpts.model
    let servedModel: string | undefined
    let dropPercent: number | undefined

    // Coalesce streamed text AND reasoning thoughts: instead of one IPC broadcast
    // (x every window) + one immutable renderer state rebuild PER token chunk,
    // buffer chunks and flush at most every ~50ms. Order is preserved by flushing
    // the active buffer before switching stream kinds (text/thought/tool/notice/error).
    let textBuf = ''
    let lastTextFlush = 0
    let thoughtBuf = ''
    let lastThoughtFlush = 0
    let emittedVisibleText = false
    const flushText = (): void => {
      if (!textBuf) return
      // Suppress whitespace-only prelude before visible text starts while
      // reasoning is streaming so a stray "\n" never splits thinking blocks.
      if (!emittedVisibleText && !textBuf.trim()) {
        textBuf = ''
        return
      }
      if (textBuf.trim()) emittedVisibleText = true
      this.emit({ type: 'text_delta', taskId, workspace, text: textBuf })
      textBuf = ''
    }
    const flushThought = (): void => {
      if (!thoughtBuf) return
      this.emit({ type: 'thought', taskId, workspace, text: thoughtBuf })
      thoughtBuf = ''
    }

    const stream = this.provider.stream(messages, toolDefs, signal, labeledOpts)
    for await (const event of stream) {
      if (signal.aborted) break

      switch (event.type) {
        case 'text': {
          if (event.text) {
            onFirstToken?.()
            text += event.text
            // Ignore whitespace-only text chunks while reasoning is active and
            // no visible text has been emitted yet so thinking stays unbroken.
            if (!emittedVisibleText && !event.text.trim() && (reasoning || thoughtBuf)) {
              break
            }
            flushThought() // keep reasoning before visible text in order
            textBuf += event.text
            const now = Date.now()
            if (now - lastTextFlush >= 50) { flushText(); lastTextFlush = now }
          }
          break
        }
        case 'reasoning': {
          if (event.text) {
            reasoning += event.text
            flushText() // keep any visible text before this thought in order
            thoughtBuf += event.text
            const now = Date.now()
            if (now - lastThoughtFlush >= 50) { flushThought(); lastThoughtFlush = now }
          }
          break
        }
        case 'tool_use': {
          flushThought()
          flushText()
          if (invalidToolStream) break
          const id = event.toolId?.trim() ? event.toolId : `tool_${pending.length}`
          const existing = pending.find(p => p.id === id)
          const initialJson = event.inputJson ?? ''
          const bytes = Buffer.byteLength(initialJson)
          if (!existing && pending.length >= MAX_TOOL_CALLS_PER_TURN) {
            invalidToolStream = `More than ${MAX_TOOL_CALLS_PER_TURN} tool calls in a single turn.`
            break
          }
          if (bytes > MAX_TOOL_INPUT_BYTES || id.length > 512 || (event.toolName?.length ?? 0) > 512) {
            invalidToolStream = 'Tool call exceeds the input size limit.'
            break
          }
          if (existing) {
            // Translating proxies can restart the same block, but not change its identity.
            if (event.toolName && existing.name && existing.name !== event.toolName) {
              invalidToolStream = 'Conflicting tool names for a single call ID.'
              break
            }
            existing.name = event.toolName ?? existing.name
            existing.inputJson = initialJson
            existing.bytes = bytes
            logEvent('orchestrator', 'tool_use_restarted', { taskId, workspace, toolId: id }, 'warn')
          } else {
            pending.push({ id, name: event.toolName ?? '', inputJson: initialJson, bytes })
          }
          if ((event.toolName ?? '') === ARTIFACT_TOOL) {
            const st = newArtifactStreamState()
            artifactStates.set(id, st)
            if (initialJson) {
              for (const step of artifactStreamAdvance(st, initialJson)) {
                if (step.kind === 'open') {
                  this.emit({
                    type: 'artifact_open',
                    taskId,
                    workspace,
                    artifactId: id,
                    kind: step.artifactKind,
                    title: step.title
                  })
                } else {
                  this.emit({ type: 'artifact_delta', taskId, workspace, artifactId: id, text: step.text })
                }
              }
            }
          }
          break
        }
        case 'tool_input': {
          if (invalidToolStream) break
          // Only a genuinely unlabelled fragment can use the single-call fallback.
          const current = event.toolId ? pending.find(p => p.id === event.toolId)
            : pending.length === 1 ? pending[0] : undefined
          if (!current) {
            invalidToolStream = 'The model streamed tool arguments that could not be matched to a specific tool call.'
            logEvent('orchestrator', 'tool_input_unattributable', { taskId, workspace, pending: pending.length }, 'warn')
            break
          }
          if (event.inputJson) {
            current.bytes += Buffer.byteLength(event.inputJson)
            if (current.bytes > MAX_TOOL_INPUT_BYTES) {
              invalidToolStream = 'Streamed tool arguments exceed the input size limit.'
              break
            }
            current.inputJson += event.inputJson
            // Mirror render_document's streamed input to its live dock pane.
            const st = artifactStates.get(current.id)
            if (st) {
              for (const step of artifactStreamAdvance(st, current.inputJson)) {
                if (step.kind === 'open') {
                  this.emit({
                    type: 'artifact_open',
                    taskId,
                    workspace,
                    artifactId: current.id,
                    kind: step.artifactKind,
                    title: step.title
                  })
                } else {
                  this.emit({ type: 'artifact_delta', taskId, workspace, artifactId: current.id, text: step.text })
                }
              }
            }
          }
          break
        }
        case 'usage': {
          if (event.usage) {
            tokenUsage.input += event.usage.inputTokens ?? 0
            tokenUsage.output += event.usage.outputTokens ?? 0
            // Cache-read tokens are a subset of inputTokens; tracked so the
            // runaway budget can charge FRESH input only (excludes re-sent cache).
            tokenUsage.cached += event.usage.cachedTokens ?? 0
            if ((event.usage.inputTokens ?? 0) > 0) {
              lastCallInput = event.usage.inputTokens ?? 0
              usageEstimated = event.usage.estimated === true
            }
            if (event.usage.upstreamTruncated) upstreamTruncated = true
            if (event.usage.dropPercent !== undefined) dropPercent = event.usage.dropPercent
            if (event.usage.requestedModel) requestedModel = event.usage.requestedModel
            if (event.usage.servedModel) servedModel = event.usage.servedModel
            if (event.usage.model) usageModel = event.usage.model
            // Forward every dimension the provider surfaced. model/latency are
            // always present now; cached/reasoning are provider-conditional and
            // only included when reported (kept optional so consumers degrade
            // gracefully).
            this.emit({
              type: 'usage',
              taskId,
              workspace,
              inputTokens: event.usage.inputTokens,
              outputTokens: event.usage.outputTokens,
              costUsd: event.usage.costUsd,
              ...(event.usage.model ? { model: event.usage.model } : {}),
              ...(typeof event.usage.latencyMs === 'number' ? { latencyMs: event.usage.latencyMs } : {}),
              ...(typeof event.usage.cachedTokens === 'number' ? { cachedTokens: event.usage.cachedTokens } : {}),
              ...(typeof event.usage.reasoningTokens === 'number' ? { reasoningTokens: event.usage.reasoningTokens } : {}),
              ...(event.usage.estimated ? { estimated: true } : {})
            })
          }
          break
        }
        case 'notice': {
          // Surface transient provider status (retries/backoff) to the UI so the
          // user sees WHY the agent paused, instead of it happening silently.
          if (event.message) {
            flushThought()
            flushText()
            this.emit({ type: 'notice', taskId, workspace, text: event.message, level: 'warn' })
          }
          break
        }
        case 'error': {
          errored = true
          const message = event.message ?? 'provider stream error'
          if (!streamErrorMessage) streamErrorMessage = message
          if (!streamErrorKind) streamErrorKind = event.kind
          if (event.retriesExhausted) streamErrorExhausted = true
          flushThought()
          flushText()
          this.emit({ type: 'error', taskId, workspace, message })
          // Fail-loud spine (F2). A provider failure — bad/absent key, a model
          // cooldown, a 429, a dead proxy, or a mid-stream error event — is the
          // single most common real failure, yet it only ever surfaced INLINE
          // (the agent:event above → the chat's error row) and never reached
          // diagnostics. Record it on the spine so it is COUNTED (MetricsRegistry:
          // `provider.rate_limited ×N`) and RETAINED (ErrorLogRegistry) — the
          // provider layer holds no bus of its own, and this is the ONE point
          // every provider error (terminal OR mid-stream) funnels through.
          // `notify:false`: it is already shown inline, so a global toast would
          // double-surface it — but it must still be counted/retained (see
          // ErrorReporter's ambient-sink doc, which names ProviderService). The
          // classified reason gives the metric its granularity.
          const classified = classifyProviderError(message, event.kind)
          reportError(this.bus, {
            code:
              classified === 'rate_limited'
                ? 'provider.rate_limited'
                : classified === 'model_error'
                  ? 'provider.model_error'
                  : 'provider.error',
            source: 'provider',
            userMessage: message,
            notify: false,
            recoverable: classified !== 'error'
          })
          break
        }
        case 'stop':
        default:
          break
      }
    }
    // Flush any buffered tail so all reasoning and narration are emitted before
    // the dispatch loop starts emitting tool_call events.
    flushThought()
    flushText()
    // The assistant message (with every tool_use input) is fully streamed by
    // now, so reconcile any live artifact (covering non-streamed tool inputs
    // and reordered JSON keys) and close its pane before the tool persists it.
    for (const [artifactId, st] of artifactStates) {
      const call = pending.find((p) => p.id === artifactId)
      const { steps, shouldClose } = reconcileArtifactStream(st, call?.inputJson ?? '')
      for (const step of steps) {
        if (step.kind === 'open') {
          this.emit({
            type: 'artifact_open',
            taskId,
            workspace,
            artifactId,
            kind: step.artifactKind,
            title: step.title
          })
        } else {
          this.emit({ type: 'artifact_delta', taskId, workspace, artifactId, text: step.text })
        }
      }
      if (shouldClose) this.emit({ type: 'artifact_close', taskId, workspace, artifactId })
    }

    if (invalidToolStream) {
      const detail = `${invalidToolStream} No tool was run. Retry with ONE tool call at a time.`
      log.warn('refusing invalid tool stream', { taskId, detail })
      // Emitted HERE: `runReactLoop` relies on streamTurn having already emitted
      // the error for every `errored` turn, so without this the user saw the turn
      // simply stop. Typed `permanent` because an auto-resume replays the same
      // durable history (which never contains this refusal) and the model emits
      // the same unlabelled parallel calls again.
      this.emit({ type: 'error', taskId, workspace, message: detail })
      return {
        text,
        reasoning,
        toolCalls: [],
        errored: true,
        errorMessage: detail,
        errorKind: 'permanent',
        tokenUsage,
        // The request DID happen and its usage is real — keep the ledger fed.
        lastCallInput,
        usageEstimated,
        ...(usageModel ? { model: usageModel } : {}),
        sentTokens,
        sentImages,
        toolTokens
      }
    }

    // ── CONTEXT-TRIM CHECK ──────────────────────────────────────────────────
    // The provider measured a MUCH smaller prompt than we sent. That means the
    // conversation was trimmed on the way out — the model read a PARTIAL
    // history and answered whatever it could still see.
    //
    // This is the failure that reads as a hallucination: a gateway that serves
    // a trimmed prompt (and often a different model) produces a confident
    // reply to the FIRST request in the session instead of the current one.
    // It is not a provider ERROR — the call succeeded — so nothing upstream
    // flags it. The only evidence is the size gap, and it was recorded in the
    // usage table and never compared with what we sent.
    //
    // Guard rails: only provider-MEASURED usage (never a local estimate), only
    // when the prompt was big enough for the gap to mean something, and a
    // generous 25% band — the local estimator over-counts images, so a small
    // shortfall is noise, not damage.
    if (!usageEstimated && lastCallInput > 0 && sentTokens >= 4_000) {
      const received = lastCallInput / sentTokens
      if (received < 0.75) {
        upstreamTruncated = true
        log.warn('provider received a trimmed prompt — the model may have answered a partial conversation', {
          taskId,
          workspace,
          sentTokens,
          receivedTokens: lastCallInput,
          ratio: Math.round(received * 100) / 100,
          model: usageModel
        })
        this.emit({
          type: 'notice',
          taskId,
          workspace,
          text: `The provider received only ${Math.round(received * 100)}% of the conversation that was sent (${lastCallInput} of ~${sentTokens} tokens). The reply may answer an earlier part of the chat.`,
          level: 'warn'
        })
      }
    }

    return {
      text,
      reasoning,
      toolCalls: pending,
      catalog,
      errored,
      errorMessage: streamErrorMessage,
      errorKind: streamErrorKind,
      errorRetriesExhausted: streamErrorExhausted,
      tokenUsage,
      lastCallInput,
      usageEstimated,
      ...(usageModel ? { model: usageModel } : {}),
      requestedModel,
      servedModel,
      dropPercent,
      sentTokens,
      sentImages,
      toolTokens,
      upstreamTruncated
    }
  }

  /**
   * The lazy tool groups to offer this turn ({@link activeGroupsFor}).
   *
   * Typed turns start CORE-only and widen through `load_tools`. Voice/island
   * start from {@link VOICE_DEFAULT_GROUPS} (browser + desktop) UNIONED with
   * whatever the conversation has since activated — so a spoken turn keeps its
   * device-control tools without a load round-trip, but no longer pays for the
   * video/document/MCP catalogs it can never use. The live MAIN assistant
   * starts from {@link LIVE_MAIN_GROUPS} (its allowlist's only lazy group,
   * `extras`, for `schedule_wake`) and team members from
   * {@link MEMBER_INITIAL_GROUPS} (CORE-only) — both unioned with whatever
   * the conversation has since activated.
   *
   * Never returns `undefined`: that value disables gating entirely (full
   * catalog) and is now reserved for catalog enumeration and tests only.
   * The live main used to be the one production caller that received it;
   * its catalog was already narrowed by the role gate (`mainMayUse`), so
   * the bypass bought nothing and hid the real rule. Members never
   * received it — a member run always went through the per-memKey map and
   * started CORE-only; the old comments claiming otherwise were stale.
   */
  /**
   * The tool schemas this turn will send, plus their token cost.
   *
   * Goes through {@link offeredToolDefs} — the same projection {@link streamTurn}
   * sends — so the compaction trigger reserves exactly the request's schemas. The
   * tier is derived here from the window rather than read off the assembled
   * context, because this runs BEFORE assembly — the compaction trigger needs the
   * number in order to reserve it. Both are pure functions of the same window, so
   * they agree.
   *
   * Not identical to the final request in one documented case: a trivial fresh
   * greeting drops to CORE on its first step. That only ever SHRINKS the set, so
   * reserving this is conservative in the right direction (the trigger fires
   * slightly early, never late).
   */
  private isOwnerPrivilegedWa(workspace: WorkspaceId, memKey: string, ownerRelay?: boolean): boolean {
    if (workspace !== 'whatsapp') return false
    if (ownerRelay === true) return true
    const conv = memKey.includes('#') ? memKey.slice(memKey.indexOf('#') + 1) : ''
    return isMasterConversation(conv)
  }

  private measureTurnTools(
    workspace: WorkspaceId,
    memKey: string,
    voiceTurn: boolean,
    live?: LiveRunRef,
    toolAllowed?: (name: string) => boolean,
    trivialFresh = false,
    ownerPrivileged = false,
    codeMode = false,
    isTeamMember = false,
    model?: string
  ): { defs: unknown[]; reserve: number } {
    try {
      const window = typeof this.provider.contextWindowFor === 'function' ? this.provider.contextWindowFor(model) : 0
      const groups = this.activeGroupsFor(memKey, voiceTurn, live, isTeamMember)
      const tier = live
        ? null
        : needsMinimalTools(window)
          ? MINIMAL_TOOL_NAMES
          : needsCompactPrompt(window) || trivialFresh
            ? CORE_TOOL_NAMES
            : null
      const noVision = typeof this.provider.modelVision === 'function' && this.provider.modelVision(model) === 'no'
      const defs = this.offeredToolDefs(workspace, groups, { noVision, tier, allow: toolAllowed, ownerPrivileged, codeMode })
      return { defs, reserve: estimateToolTokens(defs) }
    } catch (err) {
      log.warn('tool reserve measurement failed', err)
      return { defs: [], reserve: 0 }
    }
  }

  /**
   * The lazy tool groups this workspace can actually LOAD, for the system
   * prompt's group list — the same projection `offeredToolDefs` builds the
   * `load_tools` menu from: the registry enumeration for the workspace
   * (`listFor` with `undefined`), filtered by the run's tool gate, reduced
   * with `groupsPresent`. So the prompt and the menu can never disagree about
   * which groups exist here (e.g. WhatsApp: no browser/computer/team).
   * Best-effort: a failure returns undefined and the prompt falls back to the
   * full list rather than failing the turn.
   */
  private loadableGroupsFor(
    workspace: WorkspaceId,
    ownerPrivileged: boolean,
    allow: (name: string) => boolean
  ): LazyGroupId[] | undefined {
    try {
      const catalog = (this.tools.listFor(workspace, undefined, this.partitionedServers(), ownerPrivileged) as Array<{ function?: { name?: string } }>)
        .filter((d) => allow(toolName(d)))
      return groupsPresent(catalog.map(toolName))
    } catch (err) {
      log.warn('loadable groups lookup failed, prompt will list all groups', err)
      return undefined
    }
  }

  private offeredToolDefs(
    workspace: WorkspaceId,
    activeGroups: ReadonlySet<string> | undefined,
    opts: { noVision: boolean; tier: ReadonlySet<string> | null; allow?: (name: string) => boolean; ownerPrivileged?: boolean; codeMode?: boolean }
  ): unknown[] {
    const allow = opts.allow ?? ((name: string) => !isLiveOnlyTool(name))
    const partitioned = this.partitionedServers()
    const gated = (this.tools.listFor(workspace, activeGroups, partitioned, opts.ownerPrivileged) as Array<{ function?: { name?: string } }>).filter((d) => allow(toolName(d)))
    let defs = gated.filter((d) => !(opts.noVision && toolName(d).endsWith('_screenshot')))
    // CODE MODE: a blanket `mcp` load never floods the catalog. An MCP tool
    // is offered only when it is exempt (an engine server's tool, which loads
    // through its own browser/computer/video group as today, or a
    // workspace-core tool such as `mcp__whatsapp__*` on whatsapp) or when the
    // conversation holds an EXPLICIT selector for it — a whole server, one
    // domain, or one single tool. The compact index + `find_mcp_tools` are
    // what name those selectors; without one, the tool stays unloaded rather
    // than silently present. Non-MCP tools are unaffected, and when Code Mode
    // is off this block runs not at all.
    if (opts.codeMode) {
      defs = defs.filter(d => codeModeVisible(toolName(d), workspace, activeGroups))
    }
    if (defs.some((d) => toolName(d) === LOAD_TOOLS_NAME)) {
      // The menu is built from the FULL catalog enumeration — this listFor
      // with `undefined` names every group/selector the workspace CAN load;
      // it is not an offered set (only the `defs` above are offered, and
      // those went through the run's explicit activeGroups). `activeGroups`
      // itself is never undefined from run() anymore; the ternary only
      // matters for direct/test callers.
      const catalog = activeGroups === undefined ? gated : (this.tools.listFor(workspace, undefined, partitioned, opts.ownerPrivileged) as Array<{ function?: { name?: string } }>).filter((d) => allow(toolName(d)))
      const catalogNames = catalog.map(toolName)
      const present = groupsPresent(catalogNames)
      // In Code Mode, MCP tools are discovered via the cached compact index +
      // `find_mcp_tools` and loaded as single-tool selectors — omit the redundant
      // server/domain selector dump from `load_tools` to save schema tokens every step.
      const mcpSelectors = opts.codeMode ? [] : collectMcpSelectors(catalogNames)
      const loader =
        present.length > 0 || mcpSelectors.length > 0 ? loadToolsDefinitionFor(present, mcpSelectors) : null
      defs = loader
        ? defs.map((d) => (toolName(d) === LOAD_TOOLS_NAME ? loader : d))
        : defs.filter((d) => toolName(d) !== LOAD_TOOLS_NAME)
    }
    const offered = applyToolTier(defs, opts.tier)
    if (opts.codeMode && !opts.tier && allow(CODE_BATCH) && !this.tools.has(CODE_BATCH) &&
        BATCH_READS.every(name => offered.some(d => toolName(d) === name) && this.batchReadAllowed(name))) {
      offered.push(batchDefinition)
    }
    return offered
  }

  private batchReadAllowed(name: string): boolean {
    return isParallelSafeAware(this.tools) && this.tools.isParallelSafe(name) &&
      isDestructiveAware(this.tools) && !this.tools.isDestructive(name)
  }

  /**
   * Whether the catalog this turn offers actually contains a browser MCP tool
   * for `workspace` — the question `browser_engines` needs answered honestly.
   *
   * It reuses {@link offeredToolDefs}, i.e. the SAME projection the request was
   * built from, so the answer cannot drift from what the model can see: the
   * workspace gate, the lazy `browser` group, and the run's tool gate all apply.
   * Best-effort — a failure answers "not visible", which is the safe direction
   * (the caller is told to check again rather than assuming it can drive).
   */
  private toolCatalogHolds(
    workspace: WorkspaceId,
    activeGroups: ReadonlySet<string> | undefined,
    opts?: { allow?: (name: string) => boolean; ownerPrivileged?: boolean }
  ): boolean {
    try {
      const defs = this.offeredToolDefs(workspace, activeGroups, {
        noVision: false,
        tier: null,
        allow: opts?.allow ?? this.toolGateFor(undefined),
        ownerPrivileged: opts?.ownerPrivileged
      })
      return defs.some((d) => toolName(d).startsWith('mcp__browseros__'))
    } catch (err) {
      // A failed probe answers "not visible", which is the safe direction: the
      // caller is told to check again rather than assuming it can drive.
      swallow(err, 'orchestrator.browser_tool_visibility_failed', { workspace }, 'debug')
      logEvent('orchestrator', 'browser_tool_visibility_failed', { workspace }, 'debug')
      return false
    }
  }

  /**
   * The lazy tool groups to offer this turn. ALWAYS returns an explicit set —
   * never `undefined`, which disables gating entirely (full catalog) and is
   * now reserved for catalog enumeration and tests only. Every production
   * run — typed, voice, live-main, live-worker, team member — gets a named
   * base set unioned with whatever this conversation has since activated
   * through `load_tools`.
   */
  private activeGroupsFor(
    memKey: string,
    voiceTurn: boolean,
    liveRun?: LiveRunRef,
    isTeamMember = false
  ): ReadonlySet<string> {
    const activated = this.toolGroups.get(memKey)
    const activatedSet: ReadonlySet<string> =
      activated && activated.size > 0 ? new Set(activated.keys()) : NO_TOOL_GROUPS
    // Live MAIN: base set is LIVE_MAIN_GROUPS — the only lazy group its
    // fixed allowlist (`MAIN_DIRECT_TOOLS`) needs (`extras`, for
    // `schedule_wake`); every other direct tool is CORE. Unioned with
    // anything this conversation activated, so a `load_tools` activation is
    // honoured rather than silently dropped. The role gate (`mainMayUse`)
    // still refuses every tool outside the allowlist at offer AND execution,
    // so the union can never widen what the main may actually call.
    if (liveRun?.role === 'main') {
      return activatedSet.size === 0
        ? LIVE_MAIN_GROUPS
        : new Set<string>([...LIVE_MAIN_GROUPS, ...activatedSet])
    }
    // Team member: CORE-only at start (MEMBER_INITIAL_GROUPS), widened only
    // through `load_tools` on its own memKey — the same path as a typed turn.
    if (isTeamMember) {
      return activatedSet.size === 0
        ? MEMBER_INITIAL_GROUPS
        : new Set<string>([...MEMBER_INITIAL_GROUPS, ...activatedSet])
    }
    if (!voiceTurn || liveRun) return activatedSet
    if (activatedSet.size === 0) return VOICE_DEFAULT_GROUPS
    return new Set<string>([...VOICE_DEFAULT_GROUPS, ...activatedSet])
  }

  /**
   * Open a new run for `memKey`: advance its run counter and UNLOAD any tool
   * group that has gone unused for {@link TOOL_GROUP_IDLE_RUNS} runs.
   *
   * This is the "unload" half of lazy tool loading. Without it, activation was
   * permanent per conversation and a long-lived channel conversation
   * (telegram/whatsapp are one continuing session) monotonically accumulated
   * groups until it was paying for the whole catalog on every message.
   */
  /**
   * Open a new run for `memKey`: advance its run counter.
   * Activated tool groups stay active for the session so that the agent and model
   * have consistent access to loaded tools without premature auto-expiration.
   * They are released only upon context compaction or session reset / restart.
   */
  private beginToolRun(memKey: string): void {
    const run = (this.toolRuns.get(memKey) ?? 0) + 1
    this.toolRuns.set(memKey, run)
    // Auto-expire lazy tool groups & MCP schemas that have gone unused for
    // TOOL_GROUP_IDLE_RUNS turns so long sessions don't burn 3k-30k tokens/step
    // carrying stale schemas. Actively used tools stay warm via noteToolGroupUse().
    const groups = this.toolGroups.get(memKey)
    if (!groups || groups.size === 0) return
    const expired: string[] = []
    for (const [group, lastUsed] of groups.entries()) {
      if (run - lastUsed > TOOL_GROUP_IDLE_RUNS) {
        groups.delete(group)
        expired.push(group)
      }
    }
    if (expired.length > 0) {
      log.info('expired idle tool group(s) to keep context lean', { memKey, expired, idleAfterRuns: TOOL_GROUP_IDLE_RUNS })
    }
    if (groups.size === 0) this.toolGroups.delete(memKey)
  }

  /**
   * Release tool groups when a session compacts or resets so that folded older turns
   * also fold their associated tool schemas if context headroom is needed.
   * Preserves `team` when Collaborative Mode is active so orchestration tools stay loaded.
   */
  private releaseToolGroupsOnCompaction(memKey: string, keepCollabTeam = false): void {
    invalidateFileReadCache(memKey)
    const groups = this.toolGroups.get(memKey)
    if (!groups || groups.size === 0) return
    const released = [...groups.keys()].filter((g) => !(keepCollabTeam && g === 'team'))
    if (released.length > 0) {
      log.info('compaction released active tool group(s) to preserve window', { memKey, groups: released })
    }
    const lastTeam = keepCollabTeam ? groups.get('team') : undefined
    if (lastTeam !== undefined) {
      groups.clear()
      groups.set('team', lastTeam)
    } else {
      this.toolGroups.delete(memKey)
    }
  }

  /**
   * Mark the group owning `toolName` as USED in the current run, so actively-used
   * capabilities never expire out from under a working agent. Ungrouped (core)
   * tools have no group and are always available, so they are ignored.
   *
   * A namespaced MCP tool (`mcp__<server>__<tool>`) marks BOTH the blanket `mcp`
   * group (if activated) and every matching `mcp:<server>` / `mcp:<server>:<domain>`
   * selector — the selector is what most callers use, so without this it would
   * expire after a single idle run even while the agent was actively calling it.
   */
  private noteToolGroupUse(memKey: string, toolName: string): void {
    const group = toolGroupOf(toolName)
    if (!group) return
    const groups = this.toolGroups.get(memKey)
    if (!groups || groups.size === 0) return
    const run = this.toolRuns.get(memKey) ?? 0
    if (groups.has(group)) groups.set(group, run)
    // Stamp every matching MCP selector against the tool's server + domain.
    const sel = mcpSelectorOf(toolName)
    if (sel) {
      for (const key of [...groups.keys()]) {
        if (!key.startsWith('mcp:')) continue
        if (key === `mcp:${sel.server}` || key === `mcp:${sel.server}:${sel.domain}`) {
          groups.set(key, run)
        }
        // A single-tool selector (`mcp:<server>:<domain>:<tool>`) stays warm
        // while its one tool is used, exactly like a domain selector — without
        // this it would expire after idle runs even mid-task.
        const local = mcpToolLocalName(toolName)
        if (local !== undefined && key.toLowerCase() === `mcp:${sel.server}:${sel.domain}:${local}`.toLowerCase()) {
          groups.set(key, run)
        }
      }
    }
  }

  /**
   * Handle the `load_tools` meta-tool: activate the requested lazy groups for
   * this conversation so the NEXT step's catalog includes them. Emits the usual
   * tool_call/tool_result pair for UI visibility; never touches the registry or
   * approval (it changes no external state).
   */
  private handleLoadTools(
    taskId: string,
    workspace: WorkspaceId,
    call: { id: string; name: string; input: Record<string, unknown> },
    memoryKey: string,
    ownerRelay = false
  ): ToolResult {
    this.emit({ type: 'tool_call', taskId, workspace, toolId: call.id, name: call.name, input: call.input })
    const requested = normalizeGroups((call.input as { groups?: unknown }).groups)
    let result: ToolResult
    if (requested.length === 0) {
      result = {
        text: `No known tool group named. Valid groups: ${LAZY_GROUPS.map((g) => g.id).join(', ')}.`,
        isError: true
      }
    } else {
      const set = this.toolGroups.get(memoryKey) ?? new Map<string, number>()
      const already = requested.filter((g) => set.has(g))
      // Stamp each group with the CURRENT run so the idle-expiry clock starts now.
      const run = this.toolRuns.get(memoryKey) ?? 0
      for (const g of requested) set.set(g, run)
      this.toolGroups.set(memoryKey, set)
      // Count how many tools each requested group actually contributes in THIS
      // workspace, so the model learns immediately if a group is empty here
      // (e.g. `video` in the code workspace) instead of assuming it loaded.
      // Domain selectors (`mcp:<server>[:<domain>]`) are NOT lazy groups — they
      // ride inside `activeGroups` for the `mcp` visibility check, so count
      // them by selector match instead of `toolGroupOf`.
      const partitioned = this.partitionedServers()
      const ownerPrivileged = this.isOwnerPrivilegedWa(workspace, memoryKey, ownerRelay)
      const nowVisible = this.tools.listFor(workspace, new Set(set.keys()), partitioned, ownerPrivileged) as Array<{ function?: { name?: string } }>
      const countFor = (g: string): number => {
        if (g === 'mcp') {
          return nowVisible.filter((d) => toolGroupOf(d.function?.name ?? '') === g).length
        }
        if (g.startsWith('mcp:')) {
          const parts = g.split(':')
          const [, server, domain, tool] = parts
          // Single-tool selector (`mcp:<server>:<domain>:<tool>`, Code Mode):
          // counts EXACTLY that one tool, never the whole domain. Compared
          // case-insensitively — `normalizeGroups` lowercases selectors while
          // registered tool names keep their server-supplied case.
          if (parts.length === 4 && tool !== undefined) {
            return nowVisible.filter((d) => {
              const name = d.function?.name ?? ''
              const sel = mcpSelectorOf(name)
              return !!sel && sel.server === server && sel.domain === domain && (mcpToolLocalName(name) ?? '').toLowerCase() === tool.toLowerCase()
            }).length
          }
          return nowVisible.filter((d) => {
            const sel = mcpSelectorOf(d.function?.name ?? '')
            return !!sel && sel.server === server && (!domain || sel.domain === domain)
          }).length
        }
        return nowVisible.filter((d) => toolGroupOf(d.function?.name ?? '') === g).length
      }
      const empties = requested.filter((g) => countFor(g) === 0 && g !== 'mcp')
      const parts = requested.map((g) => `${g} (${countFor(g)})`)
      let text =
        `Loaded tool group(s): ${parts.join(', ')}. Those tools are now in your catalog — call them ` +
        'directly from your next step onward.'
      // Big-server domain index: when `mcp` was requested and partitioned
      // servers exist, their tools did NOT flood the catalog — name each domain
      // with its exact selector so the agent loads one shelf at a time.
      const wantsMcp = requested.includes('mcp')
      const indexText = wantsMcp ? this.domainIndexText() : ''
      if (indexText) text += `\n\n${indexText}`
      if (empties.length > 0) text += `\n\nNOTE: ${empties.join(', ')} gave you NO tools in the ${workspace} workspace. ` + this.mcpLoadDiagnosis(workspace, empties, ownerPrivileged)
      if (already.length > 0) text += ` (${already.join(', ')} was already active.)`
      result = { text }
    }
    this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: result.text, isError: result.isError })
    return result
  }

  /**
   * Why a requested MCP selector loaded ZERO tools — the answer the agent needs
   * before it tells the owner "that MCP server isn't registered".
   */
  private mcpLoadDiagnosis(workspace: WorkspaceId, requested: readonly string[], ownerPrivileged = false): string {
    const selectors = requested.filter((g) => g.startsWith('mcp:'))
    if (selectors.length === 0) {
      return `The group exists but offers nothing in the ${workspace} workspace.`
    }
    let catalogNames: string[] = []
    try {
      catalogNames = (this.tools.listFor(workspace, undefined, undefined, ownerPrivileged) as Array<{ function?: { name?: string } }>)
        .map((d) => d.function?.name ?? '')
        .filter((name) => name.startsWith('mcp__'))
    } catch (err) {
      swallow(err, 'orchestrator.mcp_load_diagnosis_failed', { workspace }, 'warn')
      return 'Could not enumerate the MCP catalog to explain the empty load.'
    }
    const whole = collectMcpSelectors(catalogNames).filter((s) => s.split(':').length === 2)
    const parts: string[] = []
    if (whole.length > 0) {
      parts.push(`MCP server(s) this workspace CAN select: ${whole.join(', ')}.`)
    } else {
      parts.push('No MCP server is connected for this workspace at all.')
    }
    const missing = selectors.filter((selector) => {
      const parts = selector.split(':')
      const [, server, domain, tool] = parts
      return !catalogNames.some((name) => {
        const sel = mcpSelectorOf(name)
        if (sel === undefined || sel.server !== server || (domain && sel.domain !== domain)) return false
        // Single-tool selector: the server/domain must also hold THAT tool.
        if (parts.length === 4 && tool !== undefined) return (mcpToolLocalName(name) ?? '').toLowerCase() === tool.toLowerCase()
        return true
      })
    })
    if (missing.length > 0) {
      parts.push(
        `No connected server matches: ${missing.join(', ')}. A server listed in the Marketplace or in ` +
          '`mcp-servers.json` only reaches your catalog after the app connects it on boot (or after the owner clicks Enable / adds it) — ' +
          'check the Marketplace MCP tab or restart before telling the owner it cannot work.'
      )
    }
    return parts.join(' ')
  }

  /**
   * The domain INDEX for partitioned MCP servers: server → domains with
   * counts + the exact `load_tools` selector for each. Empty when no server is
   * partitioned. This is what keeps an 83-tool server from flooding the catalog:
   * blanket `mcp` loads every SMALL server fully (unchanged) while each big
   * server's tools stay behind their domain selectors.
   *
   * Wording is load-bearing: small split servers (`ws-gmail`, …) render as a
   * single quiet line WITHOUT the "too many to load at once" warning — they
   * are few tools, not a flood. Only servers OVER the partition threshold
   * carry the warning. Splitting the two big Workspace servers replaced two
   * warning lines with twelve quiet ones.
   */
  private domainIndexText(): string {
    let inv: Record<string, Record<string, number>> | undefined
    try {
      inv = this.getDomainInventory?.()
    } catch (err) {
      swallow(err, 'orchestrator.domain_inventory_failed', {}, 'warn')
      inv = undefined
    }
    if (!inv) return ''
    const partitioned = this.partitionedServers()
    const lines: string[] = []
    for (const [server, domains] of Object.entries(inv)) {
      if (partitioned && !partitioned.has(server)) continue
      const total = Object.values(domains).reduce((a, b) => a + b, 0)
      if (total <= 0) continue
      const parts = Object.entries(domains)
        .sort((a, b) => b[1] - a[1])
        .map(([d, c]) => `${d} (${c} — load_tools(groups:["mcp:${server}:${d}"]))`)
        .join(', ')
      const big = total > MCP_DOMAIN_PARTITION_THRESHOLD
      lines.push(
        big
          ? `• ${server} — ${total} tools by domain (too many to load at once): ${parts}. ` +
            `Or load the whole server with load_tools(groups:["mcp:${server}"]).`
          : `• ${server} — ${total} tool${total === 1 ? '' : 's'} (loads on request, not with blanket mcp): ` +
            `load_tools(groups:["mcp:${server}"])` +
            (Object.keys(domains).length > 1 ? ` or one domain: ${parts}.` : '.')
      )
    }
    if (lines.length === 0) return ''
    return `MCP server(s) behind explicit selectors (a blanket mcp load skips them to protect your context):\n${lines.join('\n')}`
  }

  /** Emit the tool_call event, gate on approval, execute, emit tool_result. */
  private async handleToolCall(
    taskId: string,
    workspace: WorkspaceId,
    call: { id: string; name: string; input: Record<string, unknown> },
    signal: AbortSignal,
    memoryKey: string,
    live?: LiveRunRef,
    toolAllowed: (name: string) => boolean = (name) => !isLiveOnlyTool(name),
    ownerRelay = false,
    voiceTurn = false,
    /** The run's current step (1-based `steps` in the ReAct loop). Injected as
     *  `__step` so the file tools' per-run read cache can name the step that
     *  read a file, and so a dedup hit can name the step that ran the call.
     *  Absent for direct callers — both caches treat it as "unknown step" and
     *  fail safe (the read cache does not record without it). */
    step?: number,
    sessionId?: string,
    catalog?: TurnCatalog
  ): Promise<ToolResult> {
    // Lazy tool-group loader: intercepted HERE rather than dispatched to the
    // registry, because activation is per-conversation state the Orchestrator
    // owns (keyed by memKey). It widens the very next step's tool catalog.
    if (call.name === LOAD_TOOLS_NAME && toolAllowed(LOAD_TOOLS_NAME) && !call.input[PARSE_ERROR_KEY]) {
      return this.handleLoadTools(taskId, workspace, call, memoryKey, ownerRelay)
    }
    // Repair a mangled tool name BEFORE anything keys off it. A model commonly
    // reproduces an MCP tool name from memory (`mcp__cua-driver__get_window_state`
    // is taught only as prose in the skill/prompt) and normalizes the doubled
    // underscores to single ones — `mcp_cua-driver_get_window_state` — which then
    // misses the verbatim `has()` check below and is lost as "Unknown tool" even
    // though the tool is registered. Resolve it to the canonical name (unique
    // match only; ambiguous never guessed) so the call lands. Falls through
    // unchanged when nothing resolves, so a genuinely-absent tool still errors.
    const canonical = this.tools.resolve?.(call.name)
    if (canonical && canonical !== call.name) {
      log.debug('repaired mangled tool name', { from: call.name, to: canonical })
      call = { ...call, name: canonical }
    }
    const modelInput = sanitizeModelToolInput(call.input)
    const ownerPrivileged = this.isOwnerPrivilegedWa(workspace, memoryKey, ownerRelay)
    const seesMcpTools =
      call.name === 'browser_engines'
        ? this.toolCatalogHolds(workspace, this.activeGroupsFor(memoryKey, voiceTurn, live), {
            allow: toolAllowed,
            ownerPrivileged
          })
        : false
    const spillBase = this.getCwd?.(workspace)
    const corr = currentCorrelation()
    const toolCtx = buildToolExecutionContext({
      memoryKey,
      sessionId,
      workspace,
      taskId,
      toolId: call.id,
      seeMcpTools: seesMcpTools,
      subAgentId: corr?.subAgentId,
      spillDir: spillBase,
      step,
      ownerRelay
    })
    const conversationId = toolCtx.conversationId
    const input = attachLegacyContextFields(modelInput, toolCtx)

    this.emit({
      type: 'tool_call',
      taskId,
      workspace,
      toolId: call.id,
      name: call.name,
      input: modelInput
    })

    const batch = call.name === CODE_BATCH && Boolean(catalog?.batchOffered) && !live && (workspace === 'code' || workspace === 'assistant')
    const policyDenial = evaluateToolDispatchPolicy({
      taskId,
      toolName: call.name,
      modelInput,
      rawInput: call.input,
      parseErrorKey: PARSE_ERROR_KEY,
      toolAllowed,
      registry: call.name === CODE_BATCH ? { has: () => batch } : this.tools,
      teamHooks: this.teamHooks,
      live,
      unknownToolHelp
    })
    if (policyDenial) {
      this.emit({
        type: 'tool_result',
        taskId,
        workspace,
        toolId: call.id,
        result: policyDenial.text,
        isError: true
      })
      return policyDenial
    }

    const destructive = isDestructiveAware(this.tools) && this.tools.isDestructive(call.name, input)
    // ALWAYS route through the approval service (when present) and let IT apply
    // the policy. Gating on `destructive` here silently degraded `confirm-all`
    // to `confirm-destructive` (safe tools never prompted). The service returns
    // true immediately for tools the current policy doesn't require prompting.
    //
    // LIVE runs are AUTOPILOT: nobody is at the keyboard to click Approve during a
    // spoken conversation, and a background task must never stall on a prompt the
    // owner cannot see. Their safety comes from elsewhere — the main assistant's
    // allowlist holds no device/file-write tools, and a worker runs in a filesystem
    // + OS sandbox. Every autopilot call is still logged for the audit trail.
    if (live) {
      logEvent('live', 'autopilot_tool', { role: live.role, tool: call.name, destructive })
    } else if (this.approval) {
      // Informed consent: let the tool contribute a specific reason (e.g. "sends
      // a LOCAL FILE off-device") to the approval prompt.
      const reason = isDestructiveAware(this.tools)
        ? this.tools.approvalReason?.(call.name, input)
        : undefined
      const req: ToolApprovalRequest = {
        taskId,
        toolId: call.id,
        toolName: call.name,
        workspace,
        destructive,
        // Hide the orchestrator's injected internal fields (__scope/__taskId)
        // from the approval prompt — show only the model-supplied arguments.
        toolInput: publicInput(input),
        ...(reason ? { reason } : {})
      }
      const approved = await this.approval.request(req, signal, {
        conversationId, scope: memoryKey, ownerRelay
      })
      if (!approved) {
        const text = `Tool ${call.name} was cancelled by the user. Do not retry it; continue without this tool or ask what they'd like instead.`
        this.emit({
          type: 'tool_result',
          taskId,
          workspace,
          toolId: call.id,
          result: text,
          isError: true
        })
        return { text, isError: true }
      }
    }

    // Re-check abort AFTER approval resolves: a task cancelled during the
    // tool_call emit / approval wait must not still execute a (possibly
    // destructive) tool in the gap.
    if (signal.aborted) {
      const text = `Tool ${call.name} aborted.`
      this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
      return { text, isError: true }
    }

    // SHARED ENGINES: the browser, the desktop driver and the video studio are
    // process-wide singletons, so a run takes a lease before driving one and keeps
    // it until the run ends (the state it builds — an open page, a focused window —
    // spans calls). A busy engine makes this call WAIT its turn rather than corrupt
    // another run's session; a request that would deadlock is refused.
    if (this.leases) {
      const hooks = this.liveHooks
      const holder = { id: taskId, label: hooks ? hooks.holderLabel(live, taskId, workspace) : `your ${workspace} chat` }
      let waited: string | null = null
      const lease = await this.leases.acquireForTool(holder, call.name, signal, (resource, heldBy) => {
        waited = resource
        hooks?.noteResourceWait(live, resource, heldBy.label)
        if (!live || live.role === 'main') {
          this.emit({
            type: 'notice',
            taskId,
            workspace,
            text: `Waiting for ${resourceLabel(resource)} — ${heldBy.label} is using it.`,
            level: 'info'
          })
        }
      })
      if (waited) hooks?.noteResourceAcquired(live, waited)
      if (!lease.ok) {
        const text =
          lease.reason === 'cancelled' ? `Tool ${call.name} aborted.` : `Tool ${call.name} could not run: ${lease.reason}`
        this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
        return { text, isError: true }
      }
      if (signal.aborted) {
        const text = `Tool ${call.name} aborted.`
        this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
        return { text, isError: true }
      }
    }

    // WhatsApp capability dispatch — the explicit, independent denylist for the
    // third-party surface. The registry already enforces `visibleIn`; this is
    // belt-and-braces against a tool slipping in registered for whatsapp when
    // it must not run on an external contact's say-so. Fail-closed.
    const dispatch = dispatchDecision(call.name, workspace, conversationId, modelInput)
    if (!dispatch.ok) {
      const text = dispatch.reason ?? `Tool ${call.name} is not available in this workspace.`
      this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
      reportError(this.bus, {
        code: 'whatsapp.dispatch_refused',
        source: 'whatsapp',
        severity: 'warning',
        userMessage: 'A WhatsApp contact tried to use a tool this surface cannot run. The agent was told no.',
        error: `tool=${call.name} workspace=${workspace}`,
        recoverable: true
      })
      return { text, isError: true }
    }
    // A server can reconnect while the model streams, approval is pending,
    // or the task waits for a lease. An old grant cannot name a new handler.
    const replaced = catalog?.revision !== undefined && (this.tools.registeredAt?.(call.name) ?? 0) > catalog.revision
    const undisclosed = catalog?.codeMode && call.name.startsWith('mcp__') && !catalog.offered.has(call.name)
    if (replaced || undisclosed || !toolAllowed(call.name)) {
      const text = `Tool ${call.name} is no longer authorized by this turn's catalog. Nothing ran. Check available tools before continuing.`
      this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
      return { text, isError: true, code: 'CATALOG_CHANGED' }
    }
    // ── PER-RUN RESULT DEDUP (audit R2) ───────────────────────────────────
    // An identical pure read already ran in this run: answer from the cache
    // instead of re-executing. Placed AFTER the approval / veto / gate /
    // parse checks on purpose: a repeat still asks the user exactly as a
    // fresh call would, and still passes every ownership and veto check —
    // only the EXECUTION is skipped. `read_file` is deliberately NOT deduped
    // here: its revision-aware read cache (FileTools) is the mechanism for
    // it, and dedup would re-send the full cached content and bypass revision
    // invalidation (see toolResultCache.ts).
    //
    // The cached text is returned with the one-line "cached result from
    // step N" marker prepended. The loop verdict for this call is settled
    // with the marker STRIPPED (see execCall), so the detector fingerprints
    // the hit exactly like the original execution — a dedup hit cannot hide
    // a real loop.
    const dedupEligible = isDedupEligible(
      call.name,
      destructive,
      isParallelSafeAware(this.tools) && this.tools.isParallelSafe(call.name)
    )
    const dedupKey = dedupEligible ? dedupKeyFor(call.name, modelInput) : undefined
    const dedupHit = dedupKey !== undefined ? this.toolResultCache.get(taskId, dedupKey) : undefined
    let rawResult: ToolResult
    if (batch) {
      rawResult = await runCodeBatch(call.id, modelInput, signal, (id, { tool, ...args }, child) => {
        if (!this.batchReadAllowed(tool)) {
          return Promise.resolve({ text: `Read capability ${tool} is no longer available.`, isError: true })
        }
        // Re-enter the full gate with a fresh operation id and no batch grant.
        return this.handleToolCall(taskId, workspace, { id, name: tool, input: args }, child,
          memoryKey, live, toolAllowed, ownerRelay, voiceTurn, step, sessionId, catalog)
      })
    } else if (dedupHit) {
      logEvent('tool', 'dedup_hit', { name: call.name, fromStep: dedupHit.step }, 'debug')
      rawResult = {
        ...dedupHit.result,
        execution: { startedAt: Date.now(), finishedAt: Date.now(), outcome: 'cached' },
        text: `${dedupMarker(dedupHit.step)}\n${dedupHit.result.text}`
      }
    } else {
      rawResult = await this.tools.execute(call.name, input, signal, toolCtx)
      if (dedupEligible && dedupKey && step !== undefined && isDedupCacheable(rawResult)) {
        this.toolResultCache.set(taskId, dedupKey, rawResult, step)
      }
      // A successful mutation may have changed what a cached search/list
      // would return — drop the run's dedup entries so the next identical
      // call re-executes against current state. An MCP success counts too: a
      // server may have mutated state its `destructive` flag does not
      // describe. Even an error may follow a partial write or a lost response.
      if (destructive || call.name.startsWith('mcp__')) {
        this.toolResultCache.clearTask(taskId)
      }
    }
    // If the agent opened the browser, automatically activate the 'browser' tool group
    // for this conversation so all mcp__browseros__* driving tools are offered on the next step.
    if (call.name === 'browser_engine_start' && !rawResult.isError) {
      const set = this.toolGroups.get(memoryKey) ?? new Map<string, number>()
      const run = this.toolRuns.get(memoryKey) ?? 0
      set.set('browser', run)
      this.toolGroups.set(memoryKey, set)
    }
    // The LOOP GUARD. A structured tool failure carries a `code` — the file
    // tools report `STALE_REVISION` and `FILE_SCOPE_VIOLATION` — and a task
    // that keeps making the SAME failing call is not making progress. The
    // fingerprint is the tool name plus the target path, so two DIFFERENT
    // edits to the same file are two different attempts (legitimate work) while
    // the same edit repeated is a loop.
    //
    // A SUCCESSFUL write also reports the revision it produced, so the
    // detector can spot one task reverting a PEER's change — a conflict no
    // per-file check can see, because each write is individually valid.
    const loopOutcome = this.noteLoopAttempt(taskId, call.name, input, rawResult, workspace)
    if (loopOutcome) {
      // The detector says this task is looping. The result is REPLACED with
      // the detector's message, so the model is told to change approach or
      // escalate rather than being handed the same failure again.
      this.emit({
        type: 'tool_result',
        taskId,
        workspace,
        toolId: call.id,
        result: loopOutcome,
        isError: true
      })
      return { text: loopOutcome, isError: true, code: 'LOOP_DETECTED' }
    }
    // Media the tool POSTED into the conversation (the `post_media` tool) is
    // its own event: the transcript renders it inline as a media bubble,
    // instead of the agent having to describe the picture or paste a link.
    //
    // It is capped per message (a loop that posts a picture every step would
    // fill the transcript with a gallery nobody asked for), and the overflow is
    // NOT silently dropped — the model is told, so it can pick the few that
    // matter.
    let result = rawResult
    if (rawResult.media && rawResult.media.length > 0) {
      const accepted = this.acceptPostedMedia(taskId, rawResult.media)
      if (accepted.length < rawResult.media.length) {
        const dropped = rawResult.media.length - accepted.length
        result = {
          ...rawResult,
          text:
            `${rawResult.text}\n(Only ${MAX_CHAT_MEDIA_PER_MESSAGE} media items can be posted in one message — ` +
            `${dropped} ${dropped === 1 ? 'was' : 'were'} not posted. Pick the few that matter.)`
        }
        result.media = accepted
      }
      if (accepted.length > 0) {
        this.emit({ type: 'media', taskId, workspace, media: accepted })
      }
    }
    // Redact secret-shaped substrings before the UI-facing event too — the
    // renderer/log display of a tool's raw output is a separate surface from
    // the model-context copy scrubbed above, and both need the same defense.
    this.emit({
      type: 'tool_result',
      taskId,
      workspace,
      toolId: call.id,
      result: redactSecretsInText(result.text),
      isError: result.isError,
      images: result.images
    })
    // A file tool reports WHAT it changed: the transcript's tool card shows a
    // green +N / red -M for it, and a click on that opens the real change.
    for (const d of result.diffs ?? []) {
      this.emit({
        type: 'diff',
        taskId,
        workspace,
        toolId: call.id,
        path: d.path,
        added: d.added,
        removed: d.removed,
        // The pre-write content: the renderer cannot read it (by the time the
        // event lands, the write has usually already happened), and without it
        // the diff view has nothing to compare against. The "after" is the file
        // as it was right after THIS edit (a later edit must not rewrite what
        // this one changed).
        before: d.before,
        after: d.after,
        // The line the edit started on — the editor can jump straight to it.
        line: d.line
      })
    }
    return result
  }

  /**
   * Accept the media a tool posted, up to the per-message cap.
   *
   * WHY A CAP: a loop that posts a picture every step would fill the
   * transcript (and the persisted meta column) with a gallery nobody asked
   * for. The overflow is reported to the model, not silently dropped.
   */
  private acceptPostedMedia(taskId: string, media: ChatMediaItem[]): ChatMediaItem[] {
    const limit = this.maxMediaPerMessage ?? MAX_CHAT_MEDIA_PER_MESSAGE
    const posted = this.mediaPostedByTask.get(taskId) ?? 0
    const room = Math.max(0, limit - posted)
    const accepted = media.slice(0, room)
    this.mediaPostedByTask.set(taskId, posted + accepted.length)
    return accepted
  }

  /**
   * Retain the newest frame for a conversation scope, most-recently-used last so
   * the size bound never evicts the scope that is actively capturing. Replaces
   * any prior frame for the scope — only the latest is ever sent on the wire.
   */
  private retainFrame(memKey: string, frame: RetainedFrame): void {
    this.retainedFrames.delete(memKey)
    this.retainedFrames.set(memKey, frame)
    while (this.retainedFrames.size > MAX_RETAINED_FRAME_SCOPES) {
      const oldest = this.retainedFrames.keys().next().value
      if (oldest === undefined) break
      this.retainedFrames.delete(oldest)
    }
  }

  /**
   * The newest image any tool returned in this conversation scope.
   *
   * WHY IT IS EXPOSED: a model cannot copy a data URL it was never shown — the
   * bytes of a tool-result image never reach the transcript, only the model's
   * context. So "show me the screenshot you just took" has no handle the model
   * could pass, and the only way to put a CAPTURED picture in front of the
   * owner was to describe it. This hands the tool that handle.
   */
  lastFrameImages(scope: string): string[] {
    return this.retainedFrames.get(scope)?.images ?? []
  }

  private finish(taskId: string, workspace: WorkspaceId, reason: DoneReason): void {
    // Engine leases are held for the whole run; release them before `done` so a
    // task queued behind this run starts the moment it is over.
    this.leases?.releaseAll(taskId)
    this.emit({ type: 'done', taskId, workspace, reason })
    // AFTER the emit, so `done` is still attributed to its session. `doneWith`
    // funnels every stop through here exactly once (it is idempotency-guarded),
    // so this is the single release point for the run's session binding.
    this.sessionByTask.delete(taskId)
    // The per-message media counter dies with the run.
    this.mediaPostedByTask.delete(taskId)
    // The per-run dedup cache dies with the run — a cached result must never
    // leak into a later run (its step numbers would be meaningless there, and
    // the filesystem may have changed since).
    this.toolResultCache.clearTask(taskId)
    // The loop detector's per-task counters die with it too — they were never
    // released, so a long-lived process accumulated one entry set per run.
    this.loopDetector?.forget?.(taskId)
  }

  /**
   * Emit onto the shared agent stream, stamping the event with the SESSION its
   * task belongs to.
   *
   * Done here — the one funnel every orchestrator event passes through — rather
   * than at the ~40 `this.emit` call sites, so a new event type cannot ship
   * unattributed. `session_status` is the only member without a `taskId` (it is
   * workspace-level by design), hence the `in` guard rather than a cast.
   */
  private emit(event: AgentEvent): void {
    const sessionId = 'taskId' in event ? this.sessionByTask.get(event.taskId) : undefined
    this.bus.emit('agent:event', sessionId ? { ...event, sessionId } : event)
  }

  /**
   * Drop per-conversation runtime state for a memory scope: the provider-input
   * high-water that grounds the compaction trigger, the tool-group run counters,
   * and any retained vision frame. Called when a conversation is reset so the
   * next session starts clean — and so the maps cannot grow without bound on a
   * long-lived process that opens many conversations.
   */
  forgetScope(memKey: string): void {
    if (!memKey) return
    this.lastInputByKey.delete(memKey)
    // The ledger too (calibration, peak, compactions, persisted reading): a fresh
    // conversation's gauge must start from its own first measurement.
    this.ledger.forget(memKey)
    this.toolRuns.delete(memKey)
    this.toolGroups.delete(memKey)
    this.retainedFrames.delete(memKey)
  }

  /**
   * Announce a compaction cycle that just ran: the inline notice, the ledger
   * record (calibrated before/after — the "compacted from X%" note and the
   * post-compaction baseline), the structured report, and the summarizer's own
   * spend. One funnel for every trigger (turn start, mid-run, provider overflow,
   * voice), so no path can skip a step — the old overflow resume skipped them all.
   */
  /**
   * Attach the compaction-promotion service (§7.2 notes → KG lifecycle).
   * Called by the composition root after the service exists. Absent ⇒
   * compaction runs without promotion (prior behaviour).
   */
  attachPromotion(
    svc?: {
      promote(input: {
        memKey: string
        workspace: WorkspaceId
        sessionId?: string
        contactId?: string
        groupId?: string
        notes: string
        summary: string
        evicted: ChatMessage[]
        generation: number
        watermark?: { sessionId: string; id: number }
      }): { pending: boolean; decisionsPromoted: number; preferencesPromoted: number }
    } | null
  ): void {
    if (svc) this.promotionSvc = svc
  }
  private promotionSvc?: {
    promote(input: {
      memKey: string
      workspace: WorkspaceId
      sessionId?: string
      contactId?: string
      groupId?: string
      notes: string
      summary: string
      evicted: ChatMessage[]
      generation: number
      watermark?: { sessionId: string; id: number }
    }): { pending: boolean; decisionsPromoted: number; preferencesPromoted: number }
  } | null

  /**
   * §7.2 promotion hook body (see {@link announceCompaction}). Extracted so
   * the try/catch at the call site stays a one-liner.
   */
  private runPromotionHook(
    workspace: WorkspaceId,
    memKey: string,
    ctx: AssembledContext,
    sessionId?: string
  ): void {
    const svc = this.promotionSvc
    if (!svc) return
    if (isHardIsolatedWorkspace(workspace)) return
    const c = ctx.compaction
    if (!c) return
    const notes = this.workingMemory?.notesFor(memKey) ?? ''
    const summary = c.llmSummary ?? ''
    // Nothing durable to promote (no notes, no summary, no evicted turns).
    if (!notes.trim() && !summary.trim() && (c.evicted ?? []).length === 0) return
    // Resolve contact/group scope from the conversation key for WhatsApp.
    let contactId: string | undefined
    let groupId: string | undefined
    const wa = /^whatsapp#(.+)$/.exec(memKey)
    if (workspace === 'whatsapp' && wa?.[1]) {
      const jid = wa[1].trim()
      if (!jid) return // fail-closed: no scope ⇒ no promotion
      if (jid.endsWith('@g.us')) groupId = jid
      else contactId = jid
    }
    const watermark = this.memory?.watermark?.(memKey) ?? undefined
    const result = svc.promote({
      memKey,
      workspace,
      ...(sessionId ? { sessionId } : {}),
      ...(contactId ? { contactId } : {}),
      ...(groupId ? { groupId } : {}),
      notes,
      summary,
      evicted: c.evicted ?? [],
      generation: c.generation ?? this.memory?.digestGeneration?.(memKey) ?? 0,
      ...(watermark ? { watermark } : {}),
    })
    if (result.pending || result.decisionsPromoted > 0 || result.preferencesPromoted > 0) {
      log.info('compaction promotion', {
        memKey,
        generation: c.generation,
        decisions: result.decisionsPromoted,
        preferences: result.preferencesPromoted,
        pending: result.pending,
      })
    }
  }

  private announceCompaction(
    taskId: string,
    workspace: WorkspaceId,
    memKey: string,
    ctx: AssembledContext,
    sessionId?: string
  ): void {
    const c = ctx.compaction
    if (!c || c.compactedMessages <= 0) return
    invalidateFileReadCache(memKey)
    // §7.2 PROMOTION: archive the scope's working notes, promote durable
    // candidates (decisions/preferences) into the KG, and seed fresh
    // continuation notes — all before the turn proceeds. Best-effort and
    // synchronous-cheap (deterministic UserSignals extraction + SQLite
    // writes); a failure degrades to pending, never breaks the turn.
    // Skipped on hard-isolated surfaces (no durable promotion from contacts).
    try {
      this.runPromotionHook(workspace, memKey, ctx, sessionId)
    } catch (err) {
      // Swallowed by design — compaction already succeeded; promotion is additive.
      swallow(err, 'orchestrator.compaction_promotion_failed', { workspace, memKey }, 'warn')
    }
    this.emit({
      type: 'notice',
      taskId,
      workspace,
      // The prefix is shared with the renderer, which ABSORBS this notice into
      // the richer compaction checkpoint row (one marker per cycle) — while the
      // notice itself is what persists to the session journal, so a restored
      // transcript still shows the marker. See COMPACTION_NOTICE_PREFIX.
      text: `${COMPACTION_NOTICE_PREFIX} ${c.compactedMessages} older message(s) moved into the durable session summary.`,
      level: 'info'
    })
    this.ledger.recordCompaction(memKey, ctx.contextBefore, ctx.contextAfter, c.reason)
    this.ledger.persist(memKey, sessionId)
    log.info('context compacted', {
      taskId,
      workspace,
      reason: c.reason,
      folded: c.compactedMessages,
      before: ctx.contextBefore,
      after: ctx.contextAfter,
      usable: ctx.usableContext,
      calibration: ctx.calibration,
      llm: Boolean(c.llmSummary)
    })
    if (c.summaryUsage) this.emitSummaryUsage(taskId, workspace, c.summaryUsage, c.llmSummaryModel)
    this.reportCompaction(taskId, workspace, memKey, ctx, sessionId)
  }

  /**
   * The compaction SUMMARIZER's own provider call, as a `usage` event tagged
   * `purpose: 'compaction'`: real spend (it lands in every cumulative total) that
   * must never read as the conversation's last turn or context size. `sessionId`
   * is passed explicitly for a detached summary that can land after the run ended
   * (SessionService attributes it by that stamp once the task is unbound).
   */
  private emitSummaryUsage(
    taskId: string,
    workspace: WorkspaceId,
    usage: { inputTokens: number; outputTokens: number; reasoningTokens?: number; cachedTokens?: number; costUsd?: number; estimated?: boolean },
    model?: string,
    sessionId?: string
  ): void {
    if (!(usage.inputTokens > 0 || usage.outputTokens > 0)) return
    this.emit({
      type: 'usage',
      taskId,
      workspace,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(typeof usage.costUsd === 'number' ? { costUsd: usage.costUsd } : {}),
      ...(model ? { model } : {}),
      ...(typeof usage.cachedTokens === 'number' ? { cachedTokens: usage.cachedTokens } : {}),
      ...(typeof usage.reasoningTokens === 'number' ? { reasoningTokens: usage.reasoningTokens } : {}),
      ...(usage.estimated ? { estimated: true } : {}),
      purpose: 'compaction',
      ...(sessionId ? { sessionId } : {})
    })
  }

  /**
   * Build, cache, and emit the compaction report for a just-run cycle.
   *
   * A typed turn already awaited its LLM summary inside the seam, so the report
   * is emitted ONCE, settled: with the summary, or with the reason it did not land
   * (the deterministic digest is in place either way). A voice turn defers the
   * summary for latency: the report opens "summarizing…", the summary runs
   * detached, and it is applied ONLY if the digest has not moved on since (the
   * generation guard — a later fold or a reset makes it stale) before the
   * upgraded report is emitted.
   */
  private reportCompaction(
    taskId: string,
    workspace: WorkspaceId,
    memKey: string,
    ctx: AssembledContext,
    sessionId?: string
  ): void {
    const c = ctx.compaction
    if (!c) return
    const stampedSession = sessionIdForScopeKey(memKey)
    const base = {
      workspace,
      // Session-scope the report so the UI dropdown's MOUNT SEED cache is keyed
      // per session (the live event is already isolated). Derived from the run's
      // memory key exactly like the event stamp, so the two never disagree.
      ...(stampedSession ? { sessionId: stampedSession } : {}),
      at: Date.now(),
      compactedMessages: c.compactedMessages,
      tokensAfter: c.estimatedTokens,
      contextWindow: ctx.contextWindow,
      reason: c.reason,
      usableContext: ctx.usableContext,
      contextBefore: ctx.contextBefore,
      contextAfter: ctx.contextAfter
    }
    const publish = (r: CompactionReport): void => {
      this.memory?.recordCompactionReport?.(r)
      this.emit({ type: 'compaction_report', taskId, ...r })
    }

    const readySummary = (c.llmSummary ?? '').trim()
    if (readySummary) {
      publish({
        ...base,
        llm: true,
        pending: false,
        summary: readySummary,
        ...(c.llmSummaryModel ? { model: c.llmSummaryModel } : {})
      })
      return
    }
    const evicted = c.evicted ?? []
    const canRefine = c.summaryDeferred === true && evicted.length > 0 && typeof this.memory?.applyLlmDigest === 'function'
    if (!canRefine) {
      // LLM-ONLY SUMMARY: no heuristic prose is substituted. A cycle whose summary
      // did not land says why, so a broken summary path is visible.
      publish({ ...base, llm: false, pending: false, summary: '', ...(c.summarySkipReason ? { skipReason: c.summarySkipReason } : {}) })
      return
    }

    const report: CompactionReport = { ...base, llm: false, pending: true, summary: '' }
    publish(report)
    // Detached from the turn's AbortSignal on purpose: the refinement runs
    // concurrently with the (voice) turn it belongs to, which ends quickly — tying
    // the two together aborted the summary almost every time. It owns a
    // short-lived controller + timeout instead, and never holds the process open.
    const summaryCtl = new AbortController()
    const summaryTimer = setTimeout(() => summaryCtl.abort(), 120_000)
    if (typeof (summaryTimer as unknown as { unref?: () => void }).unref === 'function') {
      ;(summaryTimer as unknown as { unref: () => void }).unref()
    }
    const usageSession = sessionId ?? stampedSession
    void (async () => {
      const settle = (skipReason: string): void => {
        log.warn('compaction summary did not land — no LLM summary for this cycle', { reason: skipReason })
        publish({ ...report, pending: false, skipReason })
      }
      try {
        const window = typeof this.provider.contextWindowFor === 'function' ? this.provider.contextWindowFor() : ctx.contextWindow
        const targetTokens = digestBudgetFor(window, this.getLimits?.().memoryDigestTokenBudget ?? 0)
        const result = await summarizeForCompaction(
          this.provider,
          { priorDigest: c.priorDigest ?? '', evicted, targetTokens, contextWindow: ctx.contextWindow },
          summaryCtl.signal
        )
        if (result.ok && result.usage) this.emitSummaryUsage(taskId, workspace, result.usage, result.model, usageSession)
        if (!result.ok || summaryCtl.signal.aborted) {
          settle(summaryCtl.signal.aborted ? 'the summary timed out or was cancelled' : result.ok ? 'no summary' : result.reason)
          return
        }
        const applied = this.memory?.applyLlmDigest?.(memKey, result.summary, c.generation)
        if (applied === false) {
          // The digest moved on (a later fold, a handoff, a reset) while this was
          // being written; applying it now would drop newer content.
          settle('the conversation moved on before the summary landed')
          return
        }
        publish({
          ...base,
          llm: true,
          pending: false,
          summary: result.summary,
          ...(result.model ? { model: result.model } : {})
        })
      } catch (err) {
        log.warn('compaction summary refinement failed', err)
        try {
          settle(`the summary crashed: ${err instanceof Error ? err.message : String(err)}`)
        } catch (settleErr) {
          // Best-effort: the turn already has its deterministic digest.
          swallow(settleErr, 'orchestrator.compaction_summary_settle_failed', { workspace, memKey }, 'warn')
        }
      } finally {
        clearTimeout(summaryTimer)
      }
    })()
  }
  /**
   * Emit a distinct, globally-surfaceable `tool:failed` signal (payload shape =
   * `ToolFailure`) for a failed tool call. This is emitted IN ADDITION to the
   * inline `tool_result { isError }` timeline row that every failure site
   * already emits — the inline row is never replaced. It lets the SAME failure
   * also surface globally (toast/indicator) so a tool failure is never mistaken
   * for a success on any non-originating view. Each surfaced failure emits
   * exactly ONE `tool:failed`; a successful tool result (isError falsy) emits none.
   */
  private emitToolFailed(
    taskId: string,
    workspace: WorkspaceId,
    toolId: string,
    name: string,
    message: string
  ): void {
    this.bus.emit('tool:failed', { taskId, workspace, toolId, name, message, at: Date.now() })
  }
}

/** Sentinel key marking a tool-call whose argument JSON failed to parse, so the
 *  dispatcher returns an error to the model instead of running with empty args. */
const PARSE_ERROR_KEY = '__parseError'

/**
 * Turn an "unknown tool" miss into an ACTIONABLE recovery instruction instead of
 * a dead end. The dominant cause is the model reaching for a lazy/MCP tool whose
 * group isn't loaded and whose engine isn't started — so the real tool (with its
 * exact name and schema) was never offered this turn and the model reconstructed
 * the name from memory (and usually mangled it). Name-mangling is already
 * repaired upstream via `IToolRegistry.resolve`; this message handles the case
 * where the tool genuinely isn't loaded yet, telling the model the precise
 * sequence and to call the tool AS LISTED rather than typing it from memory.
 */
function unknownToolHelp(name: string): string {
  const base = `Unknown tool: ${name}.`
  if (/computer[_-]?use|cua[_-]?driver/i.test(name)) {
    return (
      base +
      ' The computer-control tools are not in your catalog yet. Do this in order:' +
      ' (1) load_tools with groups ["computer"]; (2) computer_use_start.' +
      ' The mcp__cua-driver__* tools (get_window_state, click, type_text, press_key, …) then' +
      ' appear in your tool list from the next step — call them EXACTLY as listed there, do not' +
      ' type the name from memory.'
    )
  }
  if (/browseros|browser[_-]?engine/i.test(name)) {
    return (
      base +
      ' The browser tools are not in your catalog yet: (1) load_tools with groups ["browser"];' +
      ' (2) browser_engine_start. The mcp__browseros__* tools then appear — call them exactly as listed.'
    )
  }
  if (name.startsWith('mcp')) {
    return (
      base +
      ' An MCP tool is only callable after you load its group with load_tools and start its server;' +
      ' then call it exactly as it appears in your catalog rather than reconstructing the name.'
    )
  }
  return base + ' Call a tool exactly as it appears in your current tool list.'
}

function parseInput(json: string): Record<string, unknown> {
  if (!json.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { [PARSE_ERROR_KEY]: true }
  } catch (err) {
    // Non-empty but malformed JSON: DON'T silently return {} — that runs the
    // tool with empty args (e.g. a delete/write with defaults). Flag it so the
    // dispatcher can hand a clear "your arguments weren't valid JSON" error back
    // to the model, which then retries with well-formed input.
    swallow(err, 'orchestrator.parse_tool_input_failed', { length: json.length }, 'debug')
    return { [PARSE_ERROR_KEY]: true }
  }
}

/**
 * Strip model-supplied `__`-prefixed keys and guard against non-object `call.input`
 * (null, undefined, arrays, or primitives returned by a misbehaving provider).
 */
export function sanitizeModelToolInput(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k.startsWith('__')) out[k] = v
  }
  return out
}

/** Strip the orchestrator's injected internal fields (`__scope`, `__taskId`, …)
 *  so only the model-supplied arguments are shown to the user for approval. */
function publicInput(input: Record<string, unknown>): Record<string, unknown> {
  return sanitizeModelToolInput(input)
}

/**
 * Per-result character cap for the DURABLE copy of a tool result (~48k tokens).
 *
 * WHY IT IS THIS LARGE. This is the only place content is removed from the
 * conversation OUTSIDE the compaction seam, and it is asymmetric: the live turn
 * sends the tool's FULL output, while the copy that carries forward is truncated
 * here. At the old 2,000 chars that made every substantial tool result — a web
 * search, a file read, an accessibility tree, a long command output — evaporate
 * one turn after it was produced. Two visible symptoms, both reported:
 *
 *   • the agent "forgot" research it had just done and re-ran the same tool; and
 *   • the context meter DROPPED between turns (e.g. 24% → 23%) even though the
 *     conversation only grew, because the numerator is the real request size and
 *     the request genuinely shrank when the previous turn's results were cut to
 *     2k. A meter that falls while nothing was compacted is the honest signal
 *     that carry-forward lost content.
 *
 * Raised 48k → 192k chars (~48k tokens) for Strategy-1 send-everything: a
 * typical large tool result (a long file read, a search page, a test log) is
 * 10-80k chars and must now survive VERBATIM into the next turns, so Turn 501
 * still sees what Turn 12's `read_file` returned. Only a genuinely pathological
 * result (multi-hundred-KB dumps) is still cut — and its truncation marker
 * tells the model exactly how to re-read the missing slice instead of guessing.
 *
 * RESULT CACHING (audit R2) changed the shape of that cut, not the cap: a
 * result over the registry spill threshold (16k) no longer enters durable
 * history as its capped head re-sent verbatim on every later turn — it enters
 * as a SUMMARY (head lines + tail lines + total counts + the spill path; see
 * {@link summarizeLargeToolResult}), with the spill file as ground truth.
 * This cap now bounds how much of a large result the summariser may EXAMINE
 * (its first 192k chars), so a multi-megabyte result is summarised from a
 * bounded prefix and never held verbatim. Small results (≤ 16k) still survive
 * verbatim, exactly as before.
 *
 * Under the send-everything strategy the token budget is enforced in ONE place —
 * the compaction seam at 85% of usable, which folds evicted turns into the durable summary
 * — so this cap exists only to stop a single pathological result (a multi-megabyte
 * read, a full-page DOM dump) from being written to memory verbatim. It is not a
 * context-budget knob and must never be tuned as one. Removing it entirely was
 * rejected: an unbounded result can blow the request past the provider's limit
 * before compaction gets a chance to run.
 */
const DURABLE_TOOL_RESULT_CAP = 192_000

/**
 * How much of a file's content the DURABLE transcript keeps for a diff (the
 * two sides of an edit). Small enough that a busy session does not fill the
 * database, large enough for a normal source file.
 */
const DURABLE_DIFF_TEXT_CAP = 64 * 1024

/**
 * The TOTAL diff text (both sides, every file) ONE persisted message may carry.
 *
 * WHY THIS EXISTS: the per-diff cap alone was not enough. A single
 * `edit_many` over four files kept 4 × (64k before + 64k after) = 512k of
 * text, which pushed the message's `meta` blob past the repository's 256 KiB
 * cap — and the repository's answer to an oversized meta was to DROP THE WHOLE
 * BLOB. The tool trail went with it: the tool rows lost their results, and
 * with them the green +N / red -M badges, so after a restart the edits the
 * agent had made were simply gone from the transcript.
 *
 * The total budget keeps the meta comfortably inside the cap, so the trail (and
 * the counts) always survive; only the two SIDES of a diff are dropped when
 * they do not fit, and the counts — the small part that matters most — are
 * always kept.
 */
const DURABLE_DIFF_TOTAL_CAP = 48 * 1024

/** Head lines kept in the durable summary of a large tool result. */
const DURABLE_SUMMARY_HEAD_LINES = 30
/** Tail lines kept in the durable summary of a large tool result. */
const DURABLE_SUMMARY_TAIL_LINES = 10
/** Character budget for the summary's head lines — a single pathological line
 *  (a minified file, a 100k-char JSON blob) must not make the summary as
 *  large as the result it replaces. */
const DURABLE_SUMMARY_HEAD_CHARS = 4_000
/** Character budget for the summary's tail lines. */
const DURABLE_SUMMARY_TAIL_CHARS = 2_000

/**
 * The registry's spill footer, as written by ToolRegistry.applyOutputCeiling:
 * `--- [TOOL OUTPUT CEILING: <total> chars / <lines> lines total; <omitted>
 * chars / <lines> lines omitted] ---\nFull output was saved to `<path>` …`
 * (or `TRUNCATED` when the spill itself failed, with no path). Parsed — never
 * re-derived — so the durable summary reports the FULL result's counts and the
 * spill path as ground truth.
 */
const SPILL_COUNTS_RE =
  /--- \[TOOL OUTPUT (?:CEILING|TRUNCATED): (\d+) chars \/ (\d+) lines total; (\d+) chars \/ (\d+) lines omitted\] ---/
const SPILL_PATH_RE = /Full output was saved to `([^`]+)`/
const SPILL_FOOTER_START_RE = /--- \[TOOL OUTPUT (?:CEILING|TRUNCATED): /

/** Take up to `maxLines` / `maxChars` from the START of `lines`. A first line
 *  longer than the char budget is cut to it (marked) rather than dropping the
 *  head entirely. */
function takeHeadLines(lines: string[], maxLines: number, maxChars: number): string[] {
  const out: string[] = []
  let chars = 0
  for (const line of lines) {
    if (out.length >= maxLines) break
    if (out.length === 0 && line.length > maxChars) {
      out.push(`${line.slice(0, maxChars)}…`)
      break
    }
    if (chars + line.length + 1 > maxChars) break
    out.push(line)
    chars += line.length + 1
  }
  return out
}

/** Take up to `maxLines` / `maxChars` from the END of `lines`, in order. */
function takeTailLines(lines: string[], maxLines: number, maxChars: number): string[] {
  const out: string[] = []
  let chars = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (out.length >= maxLines) break
    if (out.length === 0 && line.length > maxChars) {
      out.unshift(`${line.slice(0, maxChars)}…`)
      break
    }
    if (chars + line.length + 1 > maxChars) break
    out.unshift(line)
    chars += line.length + 1
  }
  return out
}

/**
 * Summarise a LARGE tool result for the DURABLE history copy (audit R2).
 *
 * Returns null when the result is at or below the registry spill threshold
 * (`TOOL_OUTPUT_CEILING_CHARS`): small results keep going into history
 * verbatim, exactly as today. Above it, the durable copy becomes a summary —
 * head lines + tail lines + total line/byte counts + the spill path — instead
 * of the capped head re-sent verbatim on every later turn until compaction.
 * The spill file is ground truth: the summary always names it, or says
 * plainly that there is none (the ceiling was overridden and nothing spilled).
 *
 * The LIVE turn still carries the full capped content (see `capLiveResult`);
 * only what is PERSISTED / re-sent on later turns is summarised. The
 * `DURABLE_TOOL_RESULT_CAP` bounds how much of the result the summary may
 * examine: a pathological multi-MB result is summarised from its first 192k
 * chars, never held verbatim. A registry-spilled result is already ≤ ~16k +
 * footer, so that slice is a no-op for the common case.
 *
 * The summary shape (exact):
 * ```
 * [tool result summarised for history: <totalChars> chars / <totalLines> lines total]
 * --- first <H> lines ---
 * <head lines>
 * … [<omittedLines> lines / <omittedChars> chars omitted]
 * --- last <T> lines (lines <a>–<b> of <totalLines>) ---
 * <tail lines>
 * [full output saved to `<spillPath>` — use read_file (startLine/endLine) or search_files on that path for any other part; never guess omitted lines]
 * ```
 * The tail lines are the last lines of the KEPT head (the registry's ~16k
 * prefix for a spilled result), labelled with their line range so the model
 * never mistakes them for the end of the file. When there is no spill file
 * the last line reads `[no spill file for this result — re-run the tool or
 * read the source file for any other part; never guess omitted lines]`.
 */
export function summarizeLargeToolResult(content: string): string | null {
  if (content.length <= TOOL_OUTPUT_CEILING_CHARS) return null
  const examinable =
    content.length > DURABLE_TOOL_RESULT_CAP ? content.slice(0, DURABLE_TOOL_RESULT_CAP) : content
  const counts = SPILL_COUNTS_RE.exec(content)
  const spillPath = SPILL_PATH_RE.exec(content)?.[1]
  const totalChars = counts ? Number(counts[1]) : content.length
  const totalLines = counts ? Number(counts[2]) : content.split('\n').length
  // Strip the registry footer from the text the head/tail are taken from, so
  // the summary's own lines are content, not the marker — and so the marker
  // is not quoted twice (the summary carries its own counts + spill line).
  const footerAt = examinable.search(SPILL_FOOTER_START_RE)
  const kept = (footerAt >= 0 ? examinable.slice(0, footerAt) : examinable).replace(/\n+$/, '')
  const lines = kept.split('\n')
  const head = takeHeadLines(lines, DURABLE_SUMMARY_HEAD_LINES, DURABLE_SUMMARY_HEAD_CHARS)
  const tail =
    lines.length > DURABLE_SUMMARY_HEAD_LINES + DURABLE_SUMMARY_TAIL_LINES
      ? takeTailLines(lines, DURABLE_SUMMARY_TAIL_LINES, DURABLE_SUMMARY_TAIL_CHARS)
      : []
  const shown = [...head, ...tail].join('\n')
  const omittedLines = Math.max(0, totalLines - head.length - tail.length)
  const omittedChars = Math.max(0, totalChars - shown.length)
  const tailStart = lines.length - tail.length + 1
  const parts: string[] = [
    `[tool result summarised for history: ${totalChars} chars / ${totalLines} lines total]`,
    `--- first ${head.length} line${head.length === 1 ? '' : 's'} ---`,
    head.join('\n')
  ]
  if (tail.length > 0) {
    parts.push(
      `… [${omittedLines} line${omittedLines === 1 ? '' : 's'} / ${omittedChars} chars omitted]`,
      `--- last ${tail.length} lines (lines ${tailStart}–${lines.length} of ${totalLines}) ---`,
      tail.join('\n')
    )
  } else if (omittedLines > 0 || omittedChars > 0) {
    // Short kept text (few long lines) but a much larger total: the lines
    // above are not the whole result — say so, even with no tail to show.
    parts.push(`… [${omittedLines} line${omittedLines === 1 ? '' : 's'} / ${omittedChars} chars omitted after the lines above]`)
  }
  parts.push(
    spillPath
      ? `[full output saved to \`${spillPath}\` — use read_file (startLine/endLine) or search_files on that path for any other part; never guess omitted lines]`
      : `[no spill file for this result — re-run the tool or read the source file for any other part; never guess omitted lines]`
  )
  return parts.join('\n')
}

/**
 * A memory-friendly copy of a tool-results turn: results over the spill
 * threshold are SUMMARISED (head + tail + counts + spill path — see
 * {@link summarizeLargeToolResult}) instead of carried verbatim, smaller
 * results are kept verbatim, and images are dropped (stale + huge).
 * Preserves tool_use_id pairing + error flags so the recalled trail stays a valid
 * tool_use/tool_result sequence.
 */
export function compactToolResults(m: ChatMessage): ChatMessage {
  if (!m.toolResults || m.toolResults.length === 0) return m
  // The diff-text budget for THIS message, shared by every result in it.
  let diffTextBudget = DURABLE_DIFF_TOTAL_CAP
  return {
    role: 'user',
    content: m.content ?? '',
    toolResults: m.toolResults.map((r) => ({
      toolUseId: r.toolUseId,
      ...(r.execution ? { execution: r.execution } : {}),
      content: r.content ? (summarizeLargeToolResult(r.content) ?? r.content) : r.content,
      isError: r.isError,
      // The IMAGES are dropped here (base64, megabytes, stale the moment they
      // are taken) but the MEDIA the agent POSTED is kept: it is a path, it is
      // what the transcript draws, and without it a restored session loses the
      // picture the agent put in front of the owner.
      ...(r.media && r.media.length > 0 ? { media: r.media } : {}),
      // The LINE CHANGES are kept too: they are tiny (a path and two numbers)
      // and they are what the transcript's tool card shows. Dropping them here
      // is why the green +N / red -M disappeared from a RESTORED session.
      // The two SIDES of the change (before/after) are kept as long as they are
      // small — a restored card can then still SHOW the lines that changed,
      // without the transcript storing megabytes of file content.
      ...(r.diffs && r.diffs.length > 0
        ? {
            diffs: r.diffs.map((d) => {
              const before = d.before !== undefined && d.before.length <= DURABLE_DIFF_TEXT_CAP ? d.before : undefined
              const after = d.after !== undefined && d.after.length <= DURABLE_DIFF_TEXT_CAP ? d.after : undefined
              const cost = (before?.length ?? 0) + (after?.length ?? 0)
              // The two SIDES of the change are kept only while the MESSAGE's
              // total diff-text budget allows — otherwise the persisted blob
              // outgrows the repository's meta cap and the WHOLE trail is
              // dropped (which is how a restored session lost its +N/-M).
              // The counts are always kept: they are tiny, and they are what
              // the card shows.
              const keep = cost <= diffTextBudget
              if (keep) diffTextBudget -= cost
              return {
                path: d.path,
                added: d.added,
                removed: d.removed,
                ...(keep && before !== undefined ? { before } : {}),
                ...(keep && after !== undefined ? { after } : {}),
                ...(d.line !== undefined ? { line: d.line } : {})
              }
            })
          }
        : {})
    }))
  }
}

/** Append `value` to `arr` if not already present (order-preserving). */
function pushUnique(arr: string[], value: string): void {
  if (!arr.includes(value)) arr.push(value)
}

/** Compact a tool error into a one-line episode error message. */
function truncateErr(text: string): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim()
  return clean.length > 240 ? `${clean.slice(0, 239)}…` : clean || 'error'
}

function deriveTitle(prompt: string): string {
  const trimmed = stripInternalSteering(prompt).trim().replace(/\s+/g, ' ')
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}…` : trimmed || 'New task'
}

/**
 * The CURRENT turn reaches the model with its full prompt.
 *
 * ChatService stores a turn's display text (what the person typed) in the
 * transcript and the memory window, so history stays free of envelopes. The
 * newest stored user message is also what the model reads as this turn, so
 * without this swap the envelope never reached the model: a WhatsApp turn lost
 * its header (who wrote it, owner or contact, the group lines), the WhatsApp
 * master console lost its owner and tool block, relays and worker tasks lost
 * their instructions, and a Telegram turn lost its style block.
 *
 * Swaps the newest plain user message whose text is the display text for the
 * full prompt, in the request only; memory keeps the display text. Tool-result
 * turns are never touched. No-op when the prompt is the display text.
 */
export function withTurnPrompt(history: ChatMessage[], prompt: string, displayPrompt: string | undefined): ChatMessage[] {
  const display = displayPrompt?.trim()
  if (!display || prompt.trim() === display) return history
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (!m || m.role !== 'user' || (m.toolResults?.length ?? 0) > 0) continue
    if (m.content.trim() !== display) continue
    const out = history.slice()
    out[i] = { ...m, content: prompt }
    return out
  }
  return history
}

/**
 * Strip internal steering blocks that bridges/relays prepend to the model
 * prompt — style calibration, channel envelopes, relay wrappers — so titles,
 * goals and triviality checks see the raw user text.
 *
 * The model still receives the full prompt; this is only for user-visible
 * surfaces. Mirrors the renderer's sanitizePromptDisplay.
 */
function stripInternalSteering(raw: string): string {
  if (!raw) return ''
  let clean = raw
  clean = clean.replace(/^HOW [^\n]+ ACTUALLY WRITES[^\n]*\n[\s\S]*?\[New message\]\s*/i, '')
  clean = clean.replace(/^\[New message from [^\]]+\][^\n]*\n?/i, '')
  clean = clean.replace(/^\[AGENT RELAY[^\n]*\][\s\S]*?\n\nTASK:\s*/i, '')
  clean = clean.replace(/^\[WhatsApp[^\n]*\][\s\S]*?\[New message from [^\]]+\][^\n]*\n?/i, '')
  return clean.trim() || raw
}

/** Extract a tool's name from an OpenAI/Anthropic-style tool definition. */
function toolName(def: unknown): string {
  const d = def as { function?: { name?: string }; name?: string }
  return d.function?.name ?? d.name ?? ''
}

/**
 * Apply the small-window tool tier (minimal/core) as a FLOOR, while still
 * honouring any lazy group the conversation has explicitly activated.
 *
 * `defs` is already the group-gated projection (`listFor(workspace, activeGroups)`),
 * so it contains exactly the CORE tools plus the tools of the ACTIVE groups. The
 * small-window set (MINIMAL/CORE) trims the CORE baseline down to what a tiny
 * model window can afford — but a tool the agent reached via `load_tools` (or a
 * voice/island default group) must survive that trim, or `load_tools` becomes a
 * silent no-op below the 32k threshold: the model is told the group loaded, the
 * tools never appear, and it loops until the loop-guard hard-blocks it.
 *
 * A tool can only be present in `defs` with a non-null {@link toolGroupOf} when
 * its group is active, so "keep everything the small set names OR that carries a
 * group" preserves the lean baseline on a plain turn (no groups ⇒ identical to
 * the old `smallSet.has(name)` filter) while making an activated group reachable.
 * `null` set ⇒ no small-window tier in effect ⇒ pass through unchanged.
 */
function applyToolTier<T>(defs: T[], smallSet: ReadonlySet<string> | null): T[] {
  if (!smallSet) return defs
  return defs.filter((d) => {
    const name = toolName(d)
    return smallSet.has(name) || toolGroupOf(name) !== null
  })
}
