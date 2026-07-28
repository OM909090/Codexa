import type { AgentEvent, ChatMessage, ToolResultPayload, WorkspaceId } from '@shared/types'
import type { EpisodeOutcome, ToolApprovalRequest } from '@shared/ipc'
import { createLogger } from '@shared/logger'
import { redactSecretsInText } from '../security/EnvScrubber'
import {
  ARTIFACT_TOOL,
  artifactStreamAdvance,
  newArtifactStreamState,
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
  IMemoryService,
  IOrchestrator,
  IProviderService,
  IToolRegistry,
  IWorkingMemoryService,
  RunOptions,
  ToolResult
} from '../contracts'
import { ContextAssembler } from './context'
import { isTrivialTurn, CORE_TOOL_NAMES } from './context/triviality'
import { isImageContentRejection, isPermanentProviderError } from '../provider/wire'
import { estimateToolTokens } from '../provider/TokenService'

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

/** Maximum size of a single tool input JSON (bytes) before rejection. */
const MAX_TOOL_INPUT_BYTES = 524_288 // 512 KiB

/**
 * Loop detection: if the same tool+args fingerprint repeats this many times
 * consecutively, the agent is stuck and we break the loop.
 */
const LOOP_REPEAT_THRESHOLD = 3

/**
 * Tools whose repeated IDENTICAL calls are legitimate — observation / capture /
 * wait actions. During desktop control the agent screenshots, re-reads window
 * state, or waits between actions with the very same arguments, so a repeated
 * fingerprint here is NOT a stuck loop. These are never loop-blocked (the
 * per-task step ceiling still bounds them). Matched by name or by a
 * screenshot/snapshot substring so new capture tools are covered automatically.
 */
const LOOP_EXEMPT_TOOLS = new Set<string>([
  'desktop_screenshot',
  'desktop_snapshot',
  'desktop_cursor_position',
  'desktop_list_windows',
  'desktop_active_window',
  'desktop_wait',
  'share_screenshot'
])
function isLoopExempt(name: string): boolean {
  return LOOP_EXEMPT_TOOLS.has(name) || /screenshot|snapshot/i.test(name)
}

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
]


777* Classify a provider stream `error` message into a terminal stop reason:
 *   • HTTP 429 / rate-limit / quota                → `rate_limited` (recoverable);
 *   • a PERMANENT client error (4xx other than 408/425/429) OR a gateway
 *     COOLDOWN replay ("reset after Nm" / REQUEST_BODY_INVALID / "improperly
 *     formed request") → `error` — NOT recoverable, because auto-resuming just
 *     re-sends the same rejected request and can EXTEND the cooldown (this is
 *     the loop that made one bad image knock out every workspace for ~2 min);
 *   • anything else (5xx, overloaded, network blip) → `model_error` (recoverable).
 */
export function classifyProviderError(message?: string): DoneReason {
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

/** Default cap on automatic resume attempts after a recoverable abnormal stop.
 *  Overridable via `getLimits().autoResumeMax`. Bounded so a persistently-
 *  failing task fails fast instead of resuming forever. */
const DEFAULT_AUTO_RESUME = 2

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

interface PendingToolCall {
  id: string
  name: string
  inputJson: string
}

/**
 * Tracks tool call patterns for loop detection. Detects when the model is
 * stuck calling the same tool with the same arguments in a tight cycle.
 */
class LoopDetector {
  // Fixed-capacity ring buffer: avoids the O(n) array shift on every record and
  // never grows unbounded. `count` tracks how many slots are populated (<= cap).
  private readonly maxHistory = 20
  private readonly ring: (string | undefined)[] = new Array(this.maxHistory)
  private head = 0
  private count = 0

  /** Record a tool call and return true if a loop is detected. */
  record(name: string, inputJson: string): boolean {
    // Fingerprint over the FULL args, not a prefix: two distinct large tool
    // inputs that share a long common prefix must not collide and trip a false
    // "loop detected" that kills a legitimate multi-step edit.
    const fp = `${name}:${simpleHash(inputJson)}`
    this.ring[this.head] = fp
    this.head = (this.head + 1) % this.maxHistory
    if (this.count < this.maxHistory) this.count++

    // Observation/capture/wait tools legitimately repeat with identical args —
    // never flag them as a loop (history is still recorded above so a genuine
    // loop of OTHER tools around them is still detected).
    if (isLoopExempt(name)) return false

    if (this.count < LOOP_REPEAT_THRESHOLD) return false
    // Walk backwards from the most-recent slot counting identical fingerprints.
    const mostRecent = (this.head - 1 + this.maxHistory) % this.maxHistory
    const last = this.ring[mostRecent]
    let consecutive = 0
    for (let i = 0; i < this.count; i++) {
      const idx = (mostRecent - i + this.maxHistory) % this.maxHistory
      if (this.ring[idx] === last) consecutive++
      else break
    }
    return consecutive >= LOOP_REPEAT_THRESHOLD
  }
}

/** Simple string hash for fingerprinting (not cryptographic). */
function simpleHash(s: string): string {
  let h = 0
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h + s.charCodeAt(i)) | 0
  }
  return h.toString(36)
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
   *  arguments (e.g. `run_swarm` with `fix`/`commit`) is classified correctly. */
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
 * Only the LATEST frame per scope is retained, which is exactly what the wire
 * sends anyway (`pruneOldImages` keeps images on the newest image-bearing turn
 * only), so this adds no context cost and is bounded by construction.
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
 *  (the compact persisted copy is capped separately). Bounds context growth
 *  from one huge read/command output. */
const MAX_LIVE_RESULT_CHARS = 100_000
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

  constructor(
    private readonly provider: IProviderService,
    private readonly tools: IToolRegistry,
    private readonly bus: IEventBus,
    private readonly approval?: IApprovalService,
    private readonly memory?: IMemoryService,
    private readonly identity?: IIdentityService,
    /** Live workspace root so the agent knows its current working directory. */
    private readonly getCwd?: () => string,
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
     *  so the agent's actions/results survive a restart. Optional. */
    private readonly persistTurn?: (taskId: string, message: ChatMessage) => void,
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
    private readonly isFullAccess?: (workspace: WorkspaceId) => boolean
  ) {
    this.context = new ContextAssembler(this.provider, {
      memory: this.memory,
      workingMemory: this.workingMemory,
      identity: this.identity,
      knowledge: this.knowledge,
      episodes: this.episodes,
      embeddings: this.embeddings,
      getCwd: this.getCwd,
      getSkillContext: this.getSkillContext,
      getRecipeContext: this.getRecipeContext,
      getProfileContext: this.getProfileContext,
      // Feed the configured per-block memory budgets so the volatile ceiling
      // scales with them (never clips recall the owner explicitly asked for).
      getVolatileBlockBudgetSum: () => {
        const l = this.getLimits?.()
        if (!l) return 0
        return (l.memoryDigestTokenBudget ?? 0) + (l.knowledgeContextTokenBudget ?? 0) + (l.experienceTokenBudget ?? 0)
      },
      // Cap the per-turn verbatim history so a large model window doesn't re-send
      // hundreds of thousands of tokens every step (the dominant token drain).
      getHistoryBudgetCap: () => this.getLimits?.().historyTokenBudget ?? 0
    })
  }

  async run(opts: RunOptions): Promise<void> {
    const { taskId, workspace, prompt, signal } = opts
    const memKey = opts.memoryKey ?? workspace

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

    this.emit({
      type: 'started',
      taskId,
      workspace,
      title: deriveTitle(prompt),
      // ephemeralPrompt (set by ChatService for internally-generated turns —
      // e.g. the island's spoken welcome cue) means this turn has no real user
      // message: don't surface it as a visible chat task in any window.
      ...(opts.ephemeralPrompt ? { hidden: true } : {})
    })

    // Assemble the system prompt + volatile memory blocks and run the per-turn
    // compaction seam. The context engine owns context budgeting (the shared
    // volatile-block cap + the history-fit); the Orchestrator keeps the bus +
    // logger, so notices/logs keep their existing shape and scope.
    const island = !!opts.island
    const ctx = await this.context.assemble({
      workspace,
      memKey,
      prompt,
      voice: !!opts.voice,
      island,
      voiceTurn,
      signal
    })

    if (voiceTurn) {
      // Log-only latency instrumentation: the fitted budget this voice turn ran
      // with, paired with the `voice first-token` line above.
      log.info('voice context trim', {
        taskId,
        workspace,
        ratio: ctx.historyRatio,
        historyBudget: ctx.historyBudget,
        contextWindow: ctx.contextWindow,
        trimEnabled: ctx.trimEnabled,
        compactedMessages: ctx.compaction?.compactedMessages ?? 0,
        at: runStartedAt
      })
    }
    if (ctx.compaction && ctx.compaction.compactedMessages > 0) {
      this.emit({
        type: 'notice',
        taskId,
        workspace,
        text: `Context compacted: ${ctx.compaction.compactedMessages} older message(s) moved into the durable session summary.`,
        level: 'info'
      })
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

    const systemMessages = ctx.systemMessages
    const historyBudget = ctx.historyBudget

    // One-shot CONTEXT BREAKDOWN for the UI meter's hover: the fixed prompt-side
    // overhead re-sent every step — system prompt + memory + skills (from the
    // assembler) plus the tool schemas and their MCP subset (estimated here).
    // All local estimates (the provider returns only the grand total). Best-
    // effort: a breakdown failure must never affect the turn.
    try {
      const toolDefs = this.tools.listFor(workspace)
      const isMcpDef = (d: unknown): boolean => {
        const n = (d as { function?: { name?: unknown } })?.function?.name
        return typeof n === 'string' && n.startsWith('mcp__')
      }
      this.emit({
        type: 'context_breakdown',
        taskId,
        workspace,
        systemPrompt: ctx.breakdown.systemPrompt,
        memory: ctx.breakdown.memory,
        skills: ctx.breakdown.skills,
        tools: estimateToolTokens(toolDefs),
        mcp: estimateToolTokens(toolDefs.filter(isMcpDef)),
        contextWindow: ctx.contextWindow
      })
    } catch (err) {
      log.warn('context breakdown failed', err)
    }

    // Vision capability of the current model gates screenshot tools in
    // streamTurn (text-only models must not call *_screenshot tools). Read live
    // so switching models mid-conversation updates it immediately.
    const noVision = this.provider.modelVision() === 'no'

    // Trivial FRESH first turn (a bare greeting that STARTS a conversation):
    // offer only the small core tool set on the first step instead of the full
    // ~59-tool catalog (~8k tokens of schemas). A greeting is answered in one
    // text turn with no tools, and the full catalog returns automatically on
    // the next step or any substantive/continuing turn. Excluded for internal
    // (ephemeral) turns and any conversation that already has history, so a
    // real task is never starved of tools. This is the tool half of the
    // "a bare 'hi' shouldn't cost 30–40k input tokens" fix (the memory half is
    // in ContextAssembler).
    const trivialFresh =
      !opts.ephemeralPrompt &&
      isTrivialTurn(prompt) &&
      (this.memory?.recall(memKey)?.length ?? 0) <= 1

    // Build (and, on an auto-resume, REBUILD) the request from the durable
    // memory window + the system prefix. Rebuilding after a context-exhaustion
    // compaction lets a resumed attempt run with a smaller, still-coherent
    // context rather than the oversized one that stopped.
    const rebuildMessages = (): ChatMessage[] => {
      // Durable memory holds the COMPACT results (images stripped, by design), so
      // restore the newest retained frame before handing the history back — a
      // rebuild must not leave a vision model with a transcript that says it
      // captured the screen but carries no image.
      const hist = reattachRetainedFrame(this.memory?.recall(memKey) ?? [], this.retainedFrames.get(memKey))
      return hist.length > 0
        ? [...systemMessages, ...hist, ...(opts.ephemeralPrompt ? [{ role: 'user' as const, content: prompt }] : [])]
        : [...systemMessages, { role: 'user' as const, content: prompt }]
    }
    let messages: ChatMessage[] = rebuildMessages()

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
        goal: prompt,
        startedAt,
        outcome: toEpisodeOutcome(reason),
        stepCount: steps,
        toolsUsed: [...toolsUsed],
        filesTouched,
        errors
      }
      this.episodes?.record(draft)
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
    const configuredBudget = this.getLimits?.().taskTokenBudget ?? DEFAULT_MAX_TOKENS
    const tokenBudget = new TokenBudget(
      configuredBudget === 0 ? Number.POSITIVE_INFINITY : configuredBudget
    )

    // The single-attempt ReAct loop. Returns a terminal DoneReason instead of
    // finalizing, so the auto-resume driver below can re-enter it on a
    // recoverable abnormal stop while preserving progress (durable memory + the
    // episode accumulators above).
    const runReactLoop = async (): Promise<DoneReason> => {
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
      let unsealed: { calls: Array<{ id: string; name: string }>; note: string } | null = null

      /**
       * Write the tool_result turn owed by `unsealed`, if any.
       *
       * One result per call, marked `isError` so the model treats it as a failed
       * step rather than a silent success, carrying WHY it never ran. Persisted to
       * both memory and the transcript, exactly like a real results turn, so the
       * rehydrated history is balanced.
       */
      const sealToolUses = (): void => {
        const owed = unsealed
        unsealed = null
        if (!owed || opts.ephemeralPrompt) return
        const sealTurn: ChatMessage = {
          role: 'user',
          content: '',
          toolResults: owed.calls.map((c) => ({
            toolUseId: c.id,
            content: `Tool ${c.name} did not complete: ${owed.note}`,
            isError: true
          }))
        }
        this.memory?.remember(memKey, sealTurn)
        this.persistTurn?.(taskId, sealTurn)
      }

      try {
      const maxSteps = this.getLimits?.().maxSteps ?? DEFAULT_MAX_STEPS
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

        steps++

        const turn = await this.streamTurn(
          taskId,
          workspace,
          messages,
          signal,
          noVision,
          voiceTurn ? markFirstToken : undefined,
          // Core-tools-only applies to the FIRST step of a trivial fresh turn.
          // After step 0 (a tool ran, or the model kept going) the full catalog
          // is offered again.
          trivialFresh && step === 0
        )

        // --- Hardening: accumulate token usage for budget enforcement ---
        // Charge only FRESH (non-cache-read) input. On a cache-heavy thread the
        // same prefix is re-sent every step and reported as input, but it costs a
        // fraction of fresh tokens — counting it full-weight tripped the ceiling
        // long before real consumption warranted it.
        tokenBudget.add(Math.max(0, turn.tokenUsage.input - turn.tokenUsage.cached), turn.tokenUsage.output)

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
          return classifyProviderError(turn.errorMessage)
        }
        if (signal.aborted) return 'cancelled'

        // Parse each tool input once and reuse it for both the recorded
        // tool_use block and the actual execution, so history and reality match.
        const calls = turn.toolCalls.map((c) => ({
          id: c.id,
          name: c.name,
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
          this.memory?.remember(memKey, assistantTurn)
          // Persist the assistant turn — with its tool_use blocks — to the
          // session transcript so the trail survives a restart (not just the
          // narration). Mirrors what's kept in memory.
          this.persistTurn?.(taskId, assistantTurn)
          // From here until the results turn is persisted, the durable history is
          // UNBALANCED. Record what is owed so any exit path can settle it.
          if (calls.length > 0) {
            unsealed = { calls: calls.map((c) => ({ id: c.id, name: c.name })), note: 'the run stopped first' }
          }
        }

        // No tool calls -> the model is done.
        if (calls.length === 0) {
          return 'end_turn'
        }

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

        // Execute each requested tool, pairing every result back to its call by
        // tool_use id. Consecutive PARALLEL-SAFE reads (read_file, grep, web,
        // artifact reads) run CONCURRENTLY; mutations, approval-gated tools, and
        // shared-singleton tools (browser/desktop) run serially in place. We
        // never reorder across a non-parallel call, so a read after a write
        // still observes the write.
        const toolResults: ToolResultPayload[] = new Array<ToolResultPayload>(calls.length)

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
          let result: ToolResult
          try {
            result = await this.handleToolCall(taskId, workspace, call, signal, memKey)
          } catch (err) {
            result = { text: `Tool ${call.name} threw: ${errorMessage(err)}`, isError: true }
          }
          if (result.isError) {
            errors.push({ tool: call.name, message: truncateErr(result.text) })
            // Surface this failure globally too, in addition to the inline
            // tool_result row `handleToolCall` already emitted. `execCall` is the
            // single dispatch point for the common cases (unknown-tool /
            // malformed-JSON / denied / aborted / execute-returned-error / thrown
            // tool), so exactly one `tool:failed` is emitted per surfaced failure.
            this.emitToolFailed(taskId, workspace, call.id, call.name, result.text)
          }
          // Redact secret-shaped substrings, then cap the size that enters the
          // LIVE context so one huge read can't bloat every subsequent turn.
          const safeText = capLiveResult(redactSecretsInText(result.text))
          toolResults[idx] = { toolUseId: call.id, content: safeText, isError: result.isError, images: result.images }
          if (result.images?.length) {
            const source = call.name.startsWith('browser_') ? 'browser' : 'desktop'
            for (const image of result.images) this.emit({ type: 'frame', taskId, workspace, image, source })
            // Retain the newest frame for this scope so a later rebuild (auto-resume
            // after context exhaustion, or a follow-up task on the same scope) can
            // re-attach it — durable memory intentionally has no images.
            this.retainFrame(memKey, { toolUseId: call.id, images: result.images })
          }
        }

        // Pre-pass (order-preserving): size + loop checks. A call that fails a
        // pre-check gets its error payload now and is NOT executed.
        const pending: number[] = []
        for (let i = 0; i < calls.length; i++) {
          const call = calls[i]!
          toolsUsed.add(call.name)
          const inputJson = JSON.stringify(call.input)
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
          const looped = loopDetector.record(call.name, inputJson)
          const fullAccess = this.isFullAccess?.(workspace) ?? false
          if (looped && fullAccess) {
            // Full Access = the owner is driving in unrestricted mode. Never
            // block — just log for observability and let the call run. The
            // per-task step ceiling still bounds a genuinely runaway loop.
            log.warn(`loop detected but Full Access is on — not blocking ${call.name} (ws=${workspace})`)
          } else if (looped) {
            const text = `Tool ${call.name}: detected repetitive loop (same call repeated ${LOOP_REPEAT_THRESHOLD}+ times). Breaking loop — try a different approach.`
            this.emit({ type: 'notice', taskId, workspace, text: `Loop detected: ${call.name} called repeatedly with same args`, level: 'warn' })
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
        const canParallel = (idx: number): boolean =>
          isParallelSafeAware(this.tools) && this.tools.isParallelSafe(calls[idx]!.name)
        let pi = 0
        while (pi < pending.length) {
          if (signal.aborted) {
            if (unsealed) unsealed.note = 'the turn was cancelled mid-batch'
            return 'cancelled'
          }
          const idx = pending[pi]!
          if (canParallel(idx)) {
            const batch: number[] = []
            while (pi < pending.length && canParallel(pending[pi]!)) { batch.push(pending[pi]!); pi++ }
            await Promise.all(batch.map((bi) => execCall(bi, calls[bi]!)))
          } else {
            await execCall(idx, calls[idx]!)
            pi++
          }
        }
        // Backfill any slot left unfilled (defensive) so the tool_result array
        // stays 1:1 with the tool_use blocks the API requires.
        for (let i = 0; i < calls.length; i++) {
          if (!toolResults[i]) toolResults[i] = { toolUseId: calls[i]!.id, content: '(no result)', isError: true }
        }

        // Feed tool results back as a user turn with tool_result blocks for the
        // next reasoning step. Screenshots ride along inside the tool_result so
        // vision models can "see" and decide the next action (UI-TARS loop).
        const resultsTurn: ChatMessage = { role: 'user', content: '', toolResults }
        messages.push(resultsTurn)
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
          this.memory?.remember(memKey, compact)
          // Mirror the compact results into the session transcript (with the
          // trail in `meta`) so a restart can rehydrate the exact
          // tool_use/tool_result sequence and the agent can truly continue
          // where it left off.
          this.persistTurn?.(taskId, compact)
        }
      }

      // Genuine step-count runaway limit (the loop ran its full budget without
      // the model finishing) — this stays `max_steps`, distinct from the
      // token/context-budget stops above.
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
      resumeAttempt++
      if (reason === 'context_exhausted' && this.memory && typeof this.memory.compactToTokenBudget === 'function') {
        this.memory.compactToTokenBudget(memKey, Math.max(2_000, Math.floor(historyBudget / 2)))
        messages = rebuildMessages()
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
    coreToolsOnly = false
  ): Promise<{ text: string; reasoning: string; toolCalls: PendingToolCall[]; errored: boolean; errorMessage?: string; tokenUsage: { input: number; output: number; cached: number } }> {
    let toolDefs = this.tools.listFor(workspace)
    // Hide screenshot tools from models that can't see — they'd only get
    // rejected and stall the loop. Text/DOM tools remain available.
    if (noVision) {
      toolDefs = toolDefs.filter((d) => !toolName(d).endsWith('_screenshot'))
    }
    // `say` is DISABLED (still registered, but never offered to the model). Voice
    // turns speak the NORMAL streamed reply instead of a deliberate `say` line.
    toolDefs = toolDefs.filter((d) => toolName(d) !== 'say')
    // Trivial fresh greeting: ship only the small core tool set (a greeting
    // needs no tools; this cuts ~8k tokens of schemas from the request). The
    // full catalog is restored on the next step / any substantive turn.
    if (coreToolsOnly) {
      const fullCount = toolDefs.length
      toolDefs = toolDefs.filter((d) => CORE_TOOL_NAMES.has(toolName(d)))
      log.debug('trivial turn — core tools only', { taskId, workspace, tools: toolDefs.length, of: fullCount })
    }
    const pending: PendingToolCall[] = []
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
    const tokenUsage = { input: 0, output: 0, cached: 0 }

    // Coalesce streamed text: instead of one IPC broadcast (x every window) +
    // one immutable renderer state rebuild PER token chunk (which is ~quadratic
    // on long replies), buffer chunks and flush at most every ~50ms. Order is
    // preserved by flushing before any non-text event (thought/notice/error).
    let textBuf = ''
    let lastFlush = 0
    const flushText = (): void => {
      if (!textBuf) return
      this.emit({ type: 'text_delta', taskId, workspace, text: textBuf })
      textBuf = ''
    }

    for await (const event of this.provider.stream(messages, toolDefs, signal)) {
      if (signal.aborted) break

      switch (event.type) {
        case 'text': {
          if (event.text) {
            // First streamed token -> time-to-first-token instrumentation
            // (idempotent; only wired for voice turns).
            onFirstToken?.()
            text += event.text
            textBuf += event.text
            const now = Date.now()
            if (now - lastFlush >= 50) { flushText(); lastFlush = now }
          }
          break
        }
        case 'reasoning': {
          if (event.text) {
            reasoning += event.text
            flushText() // keep text before this thought in order
            this.emit({ type: 'thought', taskId, workspace, text: event.text })
          }
          break
        }
        case 'tool_use': {
          const id = event.toolId ?? `tool_${pending.length}`
          pending.push({ id, name: event.toolName ?? '', inputJson: '' })
          if ((event.toolName ?? '') === ARTIFACT_TOOL) artifactStates.set(id, newArtifactStreamState())
          break
        }
        case 'tool_input': {
          // Route by id when the provider names the call (Wave 3.2). Falling back
          // to the newest pending call keeps an adapter that omits the id working,
          // but it is exactly the guess that let one parallel call's arguments be
          // written onto another.
          const current = event.toolId
            ? (pending.find((p) => p.id === event.toolId) ?? pending[pending.length - 1])
            : pending[pending.length - 1]
          if (current && event.inputJson) {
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
              ...(typeof event.usage.reasoningTokens === 'number' ? { reasoningTokens: event.usage.reasoningTokens } : {})
            })
          }
          break
        }
        case 'notice': {
          // Surface transient provider status (retries/backoff) to the UI so the
          // user sees WHY the agent paused, instead of it happening silently.
          if (event.message) {
            flushText()
            this.emit({ type: 'notice', taskId, workspace, text: event.message, level: 'warn' })
          }
          break
        }
        case 'error': {
          errored = true
          if (!streamErrorMessage) streamErrorMessage = event.message ?? 'provider stream error'
          flushText()
          this.emit({
            type: 'error',
            taskId,
            workspace,
            message: event.message ?? 'provider stream error'
          })
          break
        }
        case 'stop':
        default:
          break
      }
    }
    // Flush any buffered tail so all narration is emitted before the dispatch
    // loop starts emitting tool_call events (preserves text->tool ordering).
    flushText()
    // The assistant message (with every tool_use input) is fully streamed by
    // now, so any live artifact is complete — close its pane. The tool then
    // runs to persist the durable file.
    for (const [artifactId, st] of artifactStates) {
      if (st.opened) this.emit({ type: 'artifact_close', taskId, workspace, artifactId })
    }

    return { text, reasoning, toolCalls: pending, errored, errorMessage: streamErrorMessage, tokenUsage }
  }

  /** Emit the tool_call event, gate on approval, execute, emit tool_result. */
  private async handleToolCall(
    taskId: string,
    workspace: WorkspaceId,
    call: { id: string; name: string; input: Record<string, unknown> },
    signal: AbortSignal,
    memoryKey: string
  ): Promise<ToolResult> {
    // Inject the conversation scope so scope-aware tools (identity recall,
    // WhatsApp/Telegram media replies) can act on the right thread without the
    // model having to know the underlying JID/chat id. These are stripped from
    // the schema the model sees, so they never collide with model-supplied args.
    const conversationId = memoryKey.includes('#') ? memoryKey.slice(memoryKey.indexOf('#') + 1) : ''
    // Strip any model-supplied `__`-prefixed keys BEFORE injecting ours: a model
    // that emits its own `__scope`/`__taskId` must not be able to override the
    // trusted values (scope/identity spoofing across conversations).
    const modelInput: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(call.input)) if (!k.startsWith('__')) modelInput[k] = v
    const input = { ...modelInput, __scope: memoryKey, __workspace: workspace, __conversationId: conversationId, __taskId: taskId }

    this.emit({
      type: 'tool_call',
      taskId,
      workspace,
      toolId: call.id,
      name: call.name,
      input: call.input
    })

    if (!this.tools.has(call.name)) {
      const text = `Unknown tool: ${call.name}`
      this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
      return { text, isError: true }
    }

    // The model emitted malformed argument JSON. Return a clear error rather
    // than executing the tool with empty/default args (which for a write/delete
    // could be destructive) — the model then retries with valid JSON.
    if (call.input[PARSE_ERROR_KEY]) {
      const text = `Tool ${call.name}: arguments were not valid JSON. Re-issue the call with a well-formed JSON object.`
      this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
      return { text, isError: true }
    }

    const destructive = isDestructiveAware(this.tools) && this.tools.isDestructive(call.name, input)
    // ALWAYS route through the approval service (when present) and let IT apply
    // the policy. Gating on `destructive` here silently degraded `confirm-all`
    // to `confirm-destructive` (safe tools never prompted). The service returns
    // true immediately for tools the current policy doesn't require prompting.
    if (this.approval) {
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
      const approved = await this.approval.request(req, signal)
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
    // destructive) tool in the gap. (SubAgentService already does this.)
    if (signal.aborted) {
      const text = `Tool ${call.name} aborted.`
      this.emit({ type: 'tool_result', taskId, workspace, toolId: call.id, result: text, isError: true })
      return { text, isError: true }
    }

    const result = await this.tools.execute(call.name, input, signal)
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
    return result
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

  private finish(taskId: string, workspace: WorkspaceId, reason: DoneReason): void {
    this.emit({ type: 'done', taskId, workspace, reason })
  }

  private emit(event: AgentEvent): void {
    this.bus.emit('agent:event', event)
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

function parseInput(json: string): Record<string, unknown> {
  if (!json.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return { value: parsed }
  } catch {
    // Non-empty but malformed JSON: DON'T silently return {} — that runs the
    // tool with empty args (e.g. a delete/write with defaults). Flag it so the
    // dispatcher can hand a clear "your arguments weren't valid JSON" error back
    // to the model, which then retries with well-formed input.
    return { [PARSE_ERROR_KEY]: true }
  }
}

/** Strip the orchestrator's injected internal fields (`__scope`, `__taskId`, …)
 *  so only the model-supplied arguments are shown to the user for approval. */
function publicInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) if (!k.startsWith('__')) out[k] = v
  return out
}

/**
 * A memory-friendly copy of a tool-results turn: each result's text is capped
 * and images are dropped (stale + huge). Preserves tool_use_id pairing + error
 * flags so the recalled trail stays a valid tool_use/tool_result sequence.
 */
function compactToolResults(m: ChatMessage): ChatMessage {
  if (!m.toolResults || m.toolResults.length === 0) return m
  const MAX = 2000
  return {
    role: 'user',
    content: m.content ?? '',
    toolResults: m.toolResults.map((r) => ({
      toolUseId: r.toolUseId,
      content:
        r.content && r.content.length > MAX
          ? `${r.content.slice(0, MAX)}\n… [truncated ${r.content.length - MAX} chars — re-read if needed]`
          : r.content,
      isError: r.isError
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
  const trimmed = prompt.trim().replace(/\s+/g, ' ')
  return trimmed.length > 60 ? `${trimmed.slice(0, 57)}…` : trimmed || 'New task'
}

/** Extract a tool's name from an OpenAI/Anthropic-style tool definition. */
function toolName(def: unknown): string {
  const d = def as { function?: { name?: string }; name?: string }
  return d.function?.name ?? d.name ?? ''
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
