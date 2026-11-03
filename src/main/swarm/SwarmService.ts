import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createLogger } from '@shared/logger'
import { agentPrivateDir } from '../agent/agentWorkspace'
import {
  ORCHESTRATOR_ID,
  emptyMetrics,
  emptySwarmState,
  isSettled,
  type SwarmAgent,
  type SwarmAgentDoc,
  type SwarmAgentSpec,
  type SwarmDocEntry,
  type SwarmEvent,
  type SwarmKgLink,
  type SwarmLogEntry,
  type SwarmMessage,
  type SwarmMessageKind,
  type SwarmMetrics,
  type SwarmRun,
  type SwarmScope,
  type SwarmState,
  type SwarmTraceEntry
} from '@shared/swarm'
import { report, reportError } from '../core/ErrorReporter'
import { swallow } from '@shared/swallow'
import { withCorrelation } from '../core/correlation'
import { isWorkspaceId, MULTI_SESSION_WORKSPACES, parseSessionWorkspace, type WorkspaceId } from '@shared/types'
import type {
  IEpisodeService,
  IEventBus,
  IKnowledgeService,
  IProviderService,
  ISessionService,
  ISwarmService,
  IToolRegistry,
  ProviderCallOptions,
  ProviderUsage,
  SwarmDispatchContext,
  SwarmPersistence
} from '../contracts'
import { AgentRunner, type AgentRunnerDeps } from './AgentRunner'
import type { AgentWorkspaceManager } from '../services/AgentWorkspaceManager'
import { assignIds, dagState, failedDependency, findCycles, unknownDeps, type DagOutcome } from './dag'
import { SwarmDoc } from './SwarmDoc'
import { buildRepoIndex, normalizeScope, OUT_OF_TREE, repoBrief, scopeBrief, type RepoIndex } from './repoIndex'

/**
 * Folder name (inside the calling agent's private data area) used as the run root
 * when no project folder is open. Keeps rootless subagent output in the agent data
 * area rather than anywhere near a codebase.
 */
const SUBAGENT_ROOT_DIR = 'subagents'
import { renderBatchReport, resumeBrief, upstreamBrief } from './prompts'
import { clampCapabilities, resolveTools } from './toolPolicy'

const log = createLogger('swarm')

/** Hard ceiling on agents per run, whatever the orchestrator asks for. */
const MAX_AGENTS_PER_RUN = 24
/** Max agents accepted in ONE dispatch call. */
const MAX_PER_DISPATCH = 8
/** Retained trace lines per agent (its private transcript) held in memory. */
const MAX_TRACE = 300
/**
 * Trace lines read back from the store when the live buffer is cold (post-restart).
 * Higher than {@link MAX_TRACE} because the persisted history is not bounded by
 * the in-memory cap, and a restored transcript is read once rather than per event.
 */
const MAX_TRACE_READ = 1000
/** Retained messages + log lines for the run. */
const MAX_MESSAGES = 400
const MAX_LOG = 200
/** Live documents retained per agent's render area. */
const MAX_AGENT_DOCS = 6
/** Retained knowledge-graph links for the run — the only otherwise-uncapped set. */
const MAX_LINKS = 400

interface Limits {
  maxParallel: number
  maxSteps: number
  tokenBudget: number
}

/**
 * The swarm — a multi-agent runtime bound to ONE directory: whatever project the
 * Code workspace has open.
 *
 * There is no fixed pipeline here, and no invented hierarchy of personas. The
 * orchestrator is the real Code agent: it calls `swarm_map` to see the project's
 * shape, then `swarm_dispatch` to launch agents over a dependency DAG. This
 * service owns everything the agents share:
 *
 *   • the REPO INDEX — one deterministic scan, so no agent ever needs the whole
 *     tree in its context;
 *   • the SHARED PROGRESS DOCUMENT — append-only, revision-numbered, with a
 *     per-agent cursor that turns "what changed" into a bounded injection;
 *   • TOOL ISOLATION — each agent's capabilities resolve to a concrete allowlist
 *     the runtime enforces;
 *   • the MESSAGE LOG — every orchestrator↔agent and agent↔agent exchange, which
 *     is what the panel animates along the chain;
 *   • KNOWLEDGE-GRAPH LINKS — agents linked to the graph nodes they actually
 *     touched (existing nodes only; the swarm never invents one).
 *
 * Nothing here throws to a caller. A structural error fails the affected agent
 * loudly and the rest of the run continues.
 */
export class SwarmService implements ISwarmService {
  private run: SwarmRun | null = null
  private doc: SwarmDoc | null = null
  private index: RepoIndex | null = null
  private controller: AbortController | null = null
  /**
   * Every promise that can still call an agent-visible dependency (provider,
   * tool, persistence, knowledge, event bus). Entries remove themselves only
   * after their complete callback chain unwinds.
   */
  private readonly activeExecutions = new Set<Promise<unknown>>()
  /** Permanent admission latch used only by process shutdown, not UI cancel. */
  private shuttingDown = false
  /** Stable promise shared by every concurrent/repeated shutdown caller. */
  private shutdownPromise: Promise<void> | null = null

  private readonly agents = new Map<string, SwarmAgent>()
  private order: string[] = []
  private readonly traces = new Map<string, SwarmTraceEntry[]>()
  private readonly guidanceQueue = new Map<string, string[]>()
  /** agentId → last status:tool mirrored onto `agent:event` (dedupes the mirror). */
  private readonly lastMirror = new Map<string, string>()
  private messages: SwarmMessage[] = []
  private logLines: SwarmLogEntry[] = []
  private links: SwarmKgLink[] = []
  /** `agentId\0nodeId` for every recorded link — O(1) dedupe instead of a scan. */
  private readonly linkKeys = new Set<string>()
  /** Run-total tokens, for metrics. */
  private tokensSpent = 0
  /** Tokens spent by the CURRENT dispatch, for the budget check. */
  private dispatchTokens = 0
  private startedAt = 0
  /** Run-level capability ceiling, set when the run is created. */
  private allow = { write: false, shell: false }
  /**
   * Where the CURRENT dispatch came from: the workspace whose master agent called
   * `swarm_dispatch`, and that master's session id.
   *
   * Held per dispatch rather than on {@link SwarmRun} because one run can be
   * dispatched into more than once (the run is keyed by project ROOT), and each
   * batch's agents must be parented to the session that actually launched them.
   */
  private origin: { workspace: WorkspaceId; parentSessionId: string } | null = null
  /** Agents with a resume turn in flight — single-flight guard (see `resume`). */
  private readonly resuming = new Set<string>()

  constructor(
    private readonly bus: IEventBus,
    private readonly provider: IProviderService,
    private readonly tools: IToolRegistry,
    /** The Code workspace's current directory — the swarm's root. */
    private readonly getRoot: () => string,
    private readonly getLimits: () => Limits,
    private readonly store?: SwarmPersistence | null,
    /** Lazy knowledge-graph handle for linking agents to real nodes. */
    private readonly knowledge?: () => IKnowledgeService | null | undefined,
    /** Per-agent provider options (model tier / reasoning effort). */
    private readonly modelOptions?: (agent: SwarmAgent) => ProviderCallOptions | undefined,
    /** Lazy episodic-memory handle, so a settled agent's outcome feeds the
     *  "relevant past experience" block future runs are given. */
    private readonly episodes?: () => IEpisodeService | null | undefined,
    /**
     * Lazy session-service handle. Each agent is given its OWN nested session
     * (parented to the master session that dispatched it) so it is navigable,
     * addressable, and restorable. Lazy for the same reason as the two handles
     * above: the composition root builds sessions and the swarm in one pass, and
     * a direct constructor dependency would be circular.
     */
    private readonly sessions?: () => ISessionService | null | undefined,
    /**
     * Optional: when wired, each swarm agent receives its own dedicated Git
     * worktree so concurrent agents write to fully isolated directories.
     * Absent → prior behaviour: all agents share run.root.
     */
    private readonly agentWorkspaces?: AgentWorkspaceManager | null,
    /**
     * Optional: the shared conflict / edit-loop detector. When it BLOCKS an
     * agent, the agent is told to stop and the task's workspace is marked
     * blocked so the owner can see it.
     */
    private readonly loopDetector?: {
      record(attempt: {
        kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer'
        target: string
        fingerprint: string
        taskId: string
        at: number
      }): { blocked: boolean; attempts: number; message?: string }
      recordSuccess(taskId: string, kind: 'patch_rejected' | 'stale_revision' | 'scope_violation' | 'merge_conflict' | 'reverted_peer', target: string): void
    } | null
  ) {}

  /**
   * Restore the most recent run from disk (called once at boot).
   *
   * Until this existed the persisted swarm tables were write-only: `latestRun`,
   * `agentsFor`, `messagesFor` and `SwarmDoc.hydrate` had no callers, so every
   * restart presented an empty panel and every subagent session pointed at an
   * agent the runtime no longer knew about. Restoring the run is what makes a
   * subagent's session survive the process that created it.
   *
   * Agents that were mid-flight are marked FAILED rather than left `running`: the
   * process that owned their provider streams is gone, so reporting them as live
   * would be a lie the UI would spin on forever. They stay readable, and their
   * session can be resumed — which is the honest recovery.
   *
   * Never throws; a corrupt or unreadable store leaves a cold runtime.
   */
  hydrate(): void {
    if (this.run || !this.store) return
    try {
      const run = this.store.latestRun()
      if (!run) return
      // A run cannot still be mapping or running — nothing is executing it.
      const status: SwarmRun['status'] = run.status === 'running' || run.status === 'mapping' ? 'failed' : run.status
      this.run = { ...run, status }
      this.startedAt = run.createdAt
      // Fresh controller so a `cancel()` on the restored run has something to
      // abort, and so `runSignal` can fold it into a later dispatch.
      this.controller = new AbortController()
      this.doc = new SwarmDoc(run.id, this.store)
      this.doc.hydrate()
      for (const stored of this.store.agentsFor(run.id)) {
        const agent: SwarmAgent = isSettled(stored.status)
          ? stored
          : {
              ...stored,
              status: 'failed',
              activity: 'interrupted by a restart',
              error: stored.error ?? 'interrupted by a restart'
            }
        this.agents.set(agent.id, agent)
        this.order.push(agent.id)
        // Deliberately NOT seeded with the persisted transcript: `trace()` reads
        // the store and merges, so leaving this empty avoids holding every
        // agent's full history in memory for a panel that may never be opened.
        this.traces.set(agent.id, [])
        this.guidanceQueue.set(agent.id, [])
      }
      this.messages = this.store.messagesFor(run.id, MAX_MESSAGES)
      log.info('restored swarm run', run.id, `(${this.agents.size} agents)`)
    } catch (err) {
      // Leave the runtime cold rather than half-restored. The next dispatch starts
      // a clean run; nothing the user can see claims to be live.
      this.run = null
      this.doc = null
      swallow(err, 'swarm.hydrate_failed', {}, 'warn')
    }
  }

  // ── renderer-facing surface ───────────────────────────────────────────────
  state(): SwarmState {
    if (!this.run) return emptySwarmState()
    return {
      run: { ...this.run },
      agents: this.order.map((id) => this.agents.get(id)).filter((a): a is SwarmAgent => Boolean(a)).map(clone),
      doc: this.doc?.all() ?? [],
      messages: [...this.messages],
      links: [...this.links],
      scopes: this.index?.scopes ?? [],
      log: [...this.logLines],
      metrics: this.metrics()
    }
  }

  /**
   * One agent's private transcript (its own chat panel).
   *
   * Prefers the live in-memory buffer, then falls back to the persisted rows.
   * That fallback is the whole point: after a restart the buffer is empty but the
   * agent's session still exists and the owner can still open it, so the panel
   * must show what the agent actually thought and did rather than nothing. Reads
   * a wider window than {@link MAX_TRACE} because the store is not bounded by the
   * live cap.
   */
  trace(agentId: string): SwarmTraceEntry[] {
    const live = this.traces.get(agentId) ?? []
    let stored: SwarmTraceEntry[] = []
    try {
      stored = this.store?.traceFor(agentId, MAX_TRACE_READ) ?? []
    } catch (err) {
      swallow(err, 'swarm.trace_read_failed', { agentId })
    }
    if (stored.length === 0) return [...live]
    // MERGED, not either/or. The store holds the full history (including anything
    // the bounded live buffer has already evicted, and everything from before a
    // restart) while the live buffer holds whatever a persistence miss dropped.
    // Deduped by id, store order first — the panel then merges streamed rows on
    // top of this seed exactly the same way.
    const seen = new Set(stored.map((e) => e.id))
    const merged = [...stored]
    for (const entry of live) if (!seen.has(entry.id)) merged.push(entry)
    return merged
  }

  /** Rebuild the deterministic repo index for the Code workspace's directory. */
  map(): Promise<SwarmScope[]> {
    if (this.shuttingDown) return Promise.resolve([])
    // Defer the body one microtask so the execution is registered before any
    // synchronous callback can re-enter shutdown through the event bus.
    return this.trackExecution(Promise.resolve().then(() => this.rebuildMap()))
  }

  private async rebuildMap(): Promise<SwarmScope[]> {
    if (this.shuttingDown) return []
    const root = this.getRoot()
    if (!root) return []
    const signal = this.controller?.signal ?? new AbortController().signal
    this.index = await buildRepoIndex(root, signal)
    if (this.run) {
      this.run.fileCount = this.index.fileCount
      this.run.loc = this.index.loc
      this.touchRun()
    }
    this.emit({ type: 'scopes', scopes: this.index.scopes })
    return this.index.scopes
  }

  /**
   * Process-shutdown path: close admission synchronously, abort the current run,
   * then keep every dependency alive until all execution callbacks have unwound.
   * The process coordinator's global deadline is intentionally the only bound.
   */
  cancelAndDrain(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise

    // Publish the stable promise BEFORE aborting. Abort/settle emits events
    // synchronously, and one of those listeners may join shutdown re-entrantly.
    let resolveDrain!: () => void
    let rejectDrain!: (reason?: unknown) => void
    const drain = new Promise<void>((resolve, reject) => {
      resolveDrain = resolve
      rejectDrain = reject
    })
    this.shutdownPromise = drain
    this.shuttingDown = true

    try {
      this.cancel()
      Promise.allSettled([...this.activeExecutions]).then(
        () => resolveDrain(),
        (err: unknown) => rejectDrain(err)
      )
    } catch (err) {
      rejectDrain(err)
    }
    return drain
  }

  cancel(): void {
    if (!this.controller || this.controller.signal.aborted) return
    // Abort FIRST, then settle. The run controller is folded into every agent's
    // signal (see `dispatch`), so aborting actually stops the provider streams
    // and tool calls — settling alone only relabels rows in the panel while the
    // agents keep reading and writing files underneath.
    this.controller.abort()
    for (const agent of this.agents.values()) {
      if (!isSettled(agent.status)) this.settle(agent, 'failed', undefined, 'swarm cancelled')
    }
    if (this.run && this.run.status !== 'done') {
      this.run.status = 'cancelled'
      this.log('warn', 'Swarm cancelled.')
      this.touchRun()
    }
    // NOT nulled: `dispatch` folds `this.controller.signal` into the agent
    // signal, and a later dispatch on a cancelled run must stay cancelled until
    // `clear()` (or a new root) starts a fresh run.
  }

  clear(): void {
    this.cancel()
    this.run = null
    this.doc = null
    this.controller = null
    // The file map belongs to the PROJECT, not to the panel. Leaving it behind
    // made the next dispatch (which only maps when `index` is null) plan against
    // the previous project's tree.
    this.index = null
    this.agents.clear()
    this.order = []
    this.traces.clear()
    this.guidanceQueue.clear()
    this.lastMirror.clear()
    this.messages = []
    this.logLines = []
    this.links = []
    this.linkKeys.clear()
    this.tokensSpent = 0
    this.dispatchTokens = 0
    this.startedAt = 0
    // Clearing the panel clears the DURABLE rows too, so the next launch does not
    // rehydrate the run the user just dismissed.
    try {
      this.store?.clearAll()
    } catch (err) {
      swallow(err, 'swarm.clear_persist_failed', {})
    }
    this.emit({ type: 'cleared' })
  }

  /**
   * Deliver a message to an agent. Returns false only when it cannot be delivered
   * at all.
   *
   * Two paths, because an agent has two states and the owner should not have to
   * care which one it is in:
   *
   *   • RUNNING — the text is queued as guidance and the agent picks it up at its
   *     next step boundary, steering work already in flight.
   *   • SETTLED — the agent is RESUMED: a fresh turn starts, seeded with what it
   *     already established plus this instruction.
   *
   * The second path is what makes a subagent a session rather than a receipt.
   * Previously this returned false for any settled agent, so the composer in the
   * drill-in was dead the moment the agent finished — the owner could read the
   * result but never ask a follow-up.
   */
  steer(agentId: string, text: string): boolean {
    // Process shutdown is a one-way boundary. In particular, cancellation
    // settles running agents; without this guard a late steer would immediately
    // resume one and recreate provider/tool work while dependencies are closing.
    if (this.shuttingDown) return false
    const body = (text ?? '').trim()
    if (!body) return false
    const agent = this.agents.get(agentId)
    if (!agent) return false
    if (!isSettled(agent.status)) {
      const queue = this.guidanceQueue.get(agentId) ?? []
      queue.push(body)
      this.guidanceQueue.set(agentId, queue)
      this.message(ORCHESTRATOR_ID, agentId, 'steer', body)
      return true
    }
    return this.resume(agent, body)
  }

  /**
   * Start a fresh turn on a SETTLED agent, carrying its previous findings forward.
   *
   * Fire-and-observe: this returns as soon as the turn is accepted, and progress
   * reaches the UI through the same trace/agent events a dispatched agent emits.
   * Making the IPC call await the whole turn would block the caller for minutes.
   */
  private resume(agent: SwarmAgent, instruction: string): boolean {
    const run = this.run
    if (!run) return false
    // One resume at a time per agent. Without this, a double-click (or an
    // impatient second message) starts two loops that both write to the same
    // agent record and both settle it — the second settle is dropped by
    // `settle()`'s guard, so the agent would sit at `running` forever.
    if (this.resuming.has(agent.id)) return false
    this.resuming.add(agent.id)

    agent.status = 'running'
    agent.activity = 'resuming'
    delete agent.error
    agent.startedAt = agent.startedAt ?? Date.now()
    delete agent.endedAt
    this.emitAgent(agent)
    this.pushTrace(agent.id, {
      id: randomUUID(),
      at: Date.now(),
      kind: 'notice',
      // Recorded in the transcript so the resumed turn is visibly a NEW
      // instruction rather than the agent inexplicably starting to talk again.
      text: `resumed by the owner: ${clip(instruction, 200)}`
    })
    this.message(ORCHESTRATOR_ID, agent.id, 'steer', instruction)
    // Any observable callback above may synchronously begin process shutdown.
    // Do not overwrite cancel()'s terminal state or create a new runner afterward.
    if (this.shuttingDown) {
      this.resuming.delete(agent.id)
      return false
    }
    if (run.status !== 'running') {
      run.status = 'running'
      this.touchRun()
    }

    if (this.shuttingDown) {
      this.resuming.delete(agent.id)
      return false
    }

    const brief = resumeBrief({ agent, instruction })
    const runner = new AgentRunner(agent, this.runnerDeps(agent, run, '', brief))
    const signal = this.runSignal(new AbortController().signal)

    // Track the complete continuation, including result persistence and metrics.
    // Deferring runner.run ensures the promise is visible to shutdown before the
    // provider can execute or synchronously re-enter through a callback.
    // The RESUME path needs the worktree scope too. Without it the resumed
    // turn resolved its working directory to the USER'S LIVE PROJECT — so an
    // agent whose first turn wrote into its own worktree wrote into the
    // owner's repository on every subsequent turn, which is exactly the
    // collision the worktree exists to prevent.
    const resumeWorktree = this.agentWorkspaces?.getRecord(agent.id)?.worktreePath
    const execution = Promise.resolve()
      .then(() =>
        withCorrelation(
          {
            taskId: run.taskId || run.id,
            workspace: this.origin?.workspace ?? 'code',
            subAgentId: agent.id,
            ...(resumeWorktree ? { worktreeRoot: resumeWorktree } : {})
          },
          () => runner.run(signal)
        )
      )
      .then((outcome) => {
        if (outcome.status === 'done') {
          this.settle(agent, 'done', outcome.summary)
          this.message(agent.id, ORCHESTRATOR_ID, 'result', outcome.summary)
        } else {
          this.settle(agent, 'failed', undefined, outcome.error ?? 'failed')
          this.message(agent.id, ORCHESTRATOR_ID, 'blocked', outcome.error ?? 'failed')
        }
      })
      .catch((err: unknown) => {
        this.settle(agent, 'failed', undefined, errorMessage(err))
      })
      .finally(() => {
        this.resuming.delete(agent.id)
        this.pushMetrics()
      })
    this.trackExecution(execution).catch((err: unknown) => {
      swallow(err, 'swarm.resume_execution_failed', { agentId: agent.id })
    })
    return true
  }

  /** An operator note written straight into the shared progress document. */
  note(section: string, title: string, body: string, refs: string[] = []): SwarmDocEntry | null {
    if (!this.doc) return null
    const entry = this.doc.append({ section, author: 'operator', title, body, refs })
    this.emit({ type: 'doc', entry })
    this.message('operator', 'all', 'doc', `${entry.section}: ${entry.title}`)
    this.pushMetrics()
    return entry
  }

  // ── agent-facing surface (the swarm tools) ────────────────────────────────
  /**
   * Launch a batch of agents over a dependency DAG and resolve with the report
   * the orchestrator reads. Never throws.
   */
  dispatch(specs: SwarmAgentSpec[], signal: AbortSignal, ctx: SwarmDispatchContext): Promise<string> {
    if (this.shuttingDown) return Promise.resolve('Refused: the swarm is shutting down and cannot accept new work.')
    // As with map/resume, register the promise before starting the body. This
    // closes the re-entrant window where a synchronous event listener could
    // begin shutdown before the dispatch itself appeared in activeExecutions.
    const execution = Promise.resolve().then(() => this.executeDispatch(specs, signal, ctx))
    return this.trackExecution(execution)
  }

  /**
   * Has this run stopped accepting new agents?
   *
   * Read through a method rather than a local because the observable callbacks
   * fired while a dispatch is being admitted can synchronously mutate
   * `run.status` (a cancel arriving mid-admission), and TypeScript's local
   * narrowing cannot model that re-entry. Consulting the live record — plus the
   * service-wide shutdown latch — is what stops a cancelled run from being
   * resurrected into `running` by work that was already in flight.
   */
  private dispatchAdmissionClosed(run: SwarmRun): boolean {
    return this.shuttingDown || run.status === 'cancelled' || run.status === 'failed'
  }

  private async executeDispatch(specs: SwarmAgentSpec[], signal: AbortSignal, ctx: SwarmDispatchContext): Promise<string> {
    if (this.shuttingDown) return 'Refused: the swarm is shutting down and cannot accept new work.'
    // ROOT RESOLUTION — a SUBAGENT dispatch must work in EVERY workspace.
    //
    // This used to refuse outright when no project folder was open, which made
    // subagents a code-workspace-only capability. But launching subagents is how a
    // master agent protects its own context (hand off focused investigation, get
    // back only findings), and that is just as useful in assistant/telegram
    // as it is in code. Only the SWARM WORKING STYLE — `swarm_map` plus
    // scope-owning agents — is inherently about a codebase.
    //
    // So with no project open we root the run in the calling workspace's own AGENT
    // DATA AREA instead of failing. That is where agent files are supposed to live
    // (never inside a codebase), so a rootless subagent's writes land in exactly
    // the right place and its file-scope brief is simply empty.
    const projectRoot = this.getRoot()
    let root = projectRoot
    if (!root) {
      const fallback = agentPrivateDir(
        ctx.workspace ?? 'assistant',
        ctx.sessionKey ?? ctx.workspace ?? 'main',
        SUBAGENT_ROOT_DIR
      )
      try {
        mkdirSync(fallback, { recursive: true })
        root = fallback
      } catch (err) {
        // Cannot even create the data dir (permissions/disk) — report honestly
        // rather than pretend a run started.
        return `Could not prepare a working area for the subagents: ${err instanceof Error ? err.message : String(err)}`
      }
    }
    const valid = (specs ?? []).filter((s) => s && typeof s.task === 'string' && s.task.trim()).slice(0, MAX_PER_DISPATCH)
    if (valid.length === 0) return 'Provide at least one agent with a concrete `task`.'

    const run = this.ensureRun(root, ctx)
    // Recomputed on EVERY dispatch, not just when the run is created. It used to
    // be set past `ensureRun`'s early return, so once a run existed the write /
    // shell ceiling froze at whatever the first dispatch had — and later agents
    // silently lost those tools even though the user had granted access.
    this.allow = { write: ctx.allowWrite === true, shell: ctx.allowShell === true }
    // Who launched THIS batch. Recorded per dispatch (not per run) because a run
    // is keyed by project root and can be dispatched into repeatedly — each
    // batch's agents must be parented to the master session that asked for them.
    this.origin = this.resolveOrigin(ctx)
    const remaining = MAX_AGENTS_PER_RUN - this.agents.size
    if (remaining <= 0) {
      return `Refused: this swarm already has ${this.agents.size} agents (the per-run ceiling). Consolidate the remaining work.`
    }
    const truncated = valid.length - Math.min(valid.length, remaining)
    const accepted = valid.slice(0, remaining)

    // Re-map when there is no index OR the index is for a different directory
    // (the user reopened a project mid-run). Without the root check a stale map
    // silently outlived the project it described.
    if (!this.index || this.index.root !== root) await this.map()

    // Cancellation/shutdown can happen while the repo map is awaited. Never
    // resurrect that run by creating agents and changing it back to `running`.
    if (this.dispatchAdmissionClosed(run)) {
      return 'Swarm dispatch cancelled before any agents started.'
    }

    // Seed the id generator with the ids ALREADY live in this run. `assignIds`
    // otherwise restarts at `a1` on every dispatch, and `createAgent` would
    // overwrite the running agent holding that id.
    const assigned = assignIds(accepted, 'a', new Set(this.agents.keys()))
    const nodes: SwarmAgent[] = []
    for (const spec of assigned) {
      if (this.dispatchAdmissionClosed(run)) break
      const agent = this.createAgent(run, spec)
      nodes.push(agent)
      // Session creation, event publication, and persistence are observable and
      // may synchronously initiate shutdown. A listener can fire before cancel()
      // sees this newly-created row, so settle it explicitly if needed.
      if (this.dispatchAdmissionClosed(run)) {
        if (!isSettled(agent.status)) this.settle(agent, 'failed', undefined, 'swarm cancelled')
        break
      }
    }
    if (this.dispatchAdmissionClosed(run)) {
      return 'Swarm dispatch cancelled before any agents started.'
    }
    const batch = nodes.map((a) => a.id)

    // The token budget is PER DISPATCH. It used to be reset only when a run was
    // created, so a second dispatch against the same project started with the
    // budget already spent and every agent was failed before it ran.
    this.dispatchTokens = 0

    run.status = 'running'
    this.touchRun()
    if (this.dispatchAdmissionClosed(run)) {
      return 'Swarm dispatch cancelled before any agents started.'
    }
    this.log('info', `Dispatching ${nodes.length} agent(s) over ${this.index?.scopes.length ?? 0} scopes.`)
    if (this.dispatchAdmissionClosed(run)) {
      return 'Swarm dispatch cancelled before any agents started.'
    }

    // Fold the run controller into the tool's signal so `cancel()` (the panel's
    // Stop button) actually reaches the agents. Previously the run controller
    // gated only `buildRepoIndex`, so Stop marked agents failed while they went
    // on writing files, and `runAgent` then re-settled them as `done`.
    await this.schedule(batch, this.runSignal(signal))

    const settled = batch.map((id) => this.agents.get(id)).filter((a): a is SwarmAgent => Boolean(a))
    const failed = settled.filter((a) => a.status === 'failed')
    if (failed.length > 0) {
      reportError(this.bus, {
        code: 'swarm.agents_failed',
        source: 'agent',
        severity: 'warning',
        userMessage: `${failed.length} swarm agent${failed.length === 1 ? '' : 's'} did not finish.`,
        error: failed.map((a) => `${a.id} [${a.role}]: ${a.error ?? 'unknown'}`).join('; '),
        recoverable: true
      })
    }

    const active = [...this.agents.values()].some((a) => !isSettled(a.status))
    // A CANCELLED run stays cancelled. This used to overwrite it with `failed`,
    // because cancelling settles every agent as failed — so stopping the swarm
    // yourself was reported as the swarm breaking, and `ensureRun` (which starts a
    // fresh run for a cancelled one) then reused the run instead.
    if (!active && this.run && this.run.status !== 'cancelled') {
      this.run.status = failed.length > 0 && settled.every((a) => a.status !== 'done') ? 'failed' : 'done'
      this.touchRun()
      this.log(failed.length > 0 ? 'warn' : 'success', `Batch settled — ${settled.length} agent(s).`)
    }
    this.pushMetrics()

    let out = renderBatchReport(settled, this.doc?.revision ?? 0)
    if (truncated > 0) out += `\nNOTE: ${truncated} requested agent(s) were not launched — the per-run ceiling was reached.`
    return out
  }

  /** An agent (or the orchestrator) writes to the shared progress document. */
  writeDoc(input: { author: string; section: string; title: string; body: string; refs?: string[] }): SwarmDocEntry | null {
    return this.appendDoc(input, true)
  }

  /**
   * Append to the shared document.
   *
   * `credit` says whether the AUTHOR chose to write this. It is false for the
   * entry the runtime files on an agent's behalf when it finishes, because
   * `docWrites` is read as evidence that the agent actually coordinated — and an
   * entry the service wrote for it is not evidence of anything the agent did.
   * Either way the writer's cursor advances, so nobody is handed their own words
   * back as news.
   */
  private appendDoc(
    input: { author: string; section: string; title: string; body: string; refs?: string[] },
    credit: boolean
  ): SwarmDocEntry | null {
    if (!this.doc) return null
    const entry = this.doc.append(input)
    const agent = this.agents.get(input.author)
    if (agent) {
      if (credit) agent.docWrites += 1
      agent.docCursor = entry.rev
      this.emitAgent(agent)
    }
    this.emit({ type: 'doc', entry })
    this.message(input.author, 'all', 'doc', `${entry.section}: ${entry.title}`)
    this.pushMetrics()
    return entry
  }

  /** The shared document, as text, for an agent that asks to read it. */
  readDoc(section?: string, limit = 30): string {
    if (!this.doc) return 'There is no active swarm, so no shared document yet.'
    if (section) {
      const rows = this.doc.section(section, limit)
      if (rows.length === 0) return `No entries in section "${section}" yet.`
      return rows
        .map((e) => `#${e.rev} ${e.author} — ${e.title}${e.refs.length ? ` [${e.refs.join(', ')}]` : ''}\n${e.body}`)
        .join('\n\n')
    }
    return this.doc.render(limit)
  }

  /** One agent hands work to a named peer — recorded and animated on the chain. */
  handoff(from: string, to: string, text: string): boolean {
    const target = this.agents.get(to)
    if (!target) return false
    this.message(from, to, 'handoff', text)
    // The hand-off is also a document entry so it survives beyond the animation
    // and the receiving agent picks it up through its normal awareness channel.
    this.writeDoc({ author: from, section: 'handoff', title: `for ${target.role} (${to})`, body: text })
    return true
  }

  /** The orchestrator's own view of the project — the ranked scope table. */
  repoMap(): string {
    if (!this.index) return 'The project has not been mapped yet — call swarm_map first.'
    return repoBrief(this.index)
  }

  hasActiveRun(): boolean {
    return this.run !== null && this.run.status !== 'idle'
  }

  // ── run lifecycle ─────────────────────────────────────────────────────────
  /**
   * Reuse the live run when it is for the same root, otherwise start a fresh
   * one. Keyed on the ROOT, not the task: a swarm belongs to the directory, so
   * two turns of the same conversation extend one run and reopening a different
   * project starts a new one.
   */
  private ensureRun(root: string, ctx: SwarmDispatchContext): SwarmRun {
    // A run that can no longer admit work must NOT be handed back.
    //
    // `dispatchAdmissionClosed` refuses a run whose status is `cancelled` OR
    // `failed`, but this guard only excluded `cancelled`. So a `failed` run was
    // returned here and then rejected by the gate — for every subsequent
    // dispatch, forever, with no escape except an explicit `clear()`. Runs reach
    // `failed` routinely: `restore()` marks a run `running`/`mapping` at boot as
    // failed (the app died mid-swarm), so one restart during a swarm silently
    // disarmed every later dispatch for THAT PROJECT ROOT — the one symptom was
    // "Swarm dispatch cancelled before any agents started" on every attempt,
    // for a scope that had nothing wrong with it.
    //
    // A dead run is now replaced by a fresh one, exactly like a cancelled one.
    // Its history is dropped by the `clear()` below, which is already what
    // happens whenever a new run starts.
    if (this.run && this.run.root === root && this.run.status !== 'cancelled' && this.run.status !== 'failed') {
      this.run.goal = this.run.goal || ctx.goal
      if (ctx.taskId) this.run.taskId = ctx.taskId
      return this.run
    }
    if (this.run) this.clear()

    const now = Date.now()
    const run: SwarmRun = {
      id: `sw_${now.toString(36)}_${randomUUID().slice(0, 6)}`,
      root,
      goal: (ctx.goal || '').trim() || 'Work the open project',
      status: 'mapping',
      taskId: ctx.taskId ?? '',
      fileCount: 0,
      loc: 0,
      createdAt: now,
      updatedAt: now
    }
    this.run = run
    this.startedAt = now
    this.controller = new AbortController()
    this.doc = new SwarmDoc(run.id, this.store ?? null)
    this.tokensSpent = 0
    try {
      // RETENTION. Only the LATEST run is ever restored (`latestRun()` plus the
      // per-run reads keyed off its id), but the four swarm tables had no cleanup
      // path at all — `clearAll()` existed on the seam with no caller, so every run
      // ever executed accumulated its agents, document entries and messages forever.
      // Dropping the previous run when a new one starts keeps exactly what is
      // readable, and nothing more.
      this.store?.clearAll()
      this.store?.saveRun(run)
    } catch (err) {
      report({
        code: 'swarm.run_persist_failed',
        source: 'agent',
        severity: 'warning',
        userMessage: 'The swarm run could not be saved; it will not survive a restart.',
        error: err,
        recoverable: true,
        notify: false
      })
    }
    this.emit({ type: 'run', run: { ...run } })
    this.log('info', `Swarm started on ${root}.`)
    // The goal is the document's first entry, so every agent inherits the same
    // statement of intent instead of a paraphrase of a paraphrase.
    this.doc.append({ author: ORCHESTRATOR_ID, section: 'plan', title: 'Goal', body: run.goal })
    return run
  }

  /**
   * Resolve which workspace + master session a dispatch came from.
   *
   * `ctx.taskId` is the master's in-flight chat task, and `sessionForTask` maps it
   * back to the session `ChatService.start` bound it to — so the parent link is
   * derived from real runtime state rather than reconstructed from a key format.
   * Returns null when there is no session service or the task is unknown (tests,
   * or a dispatch that somehow arrived outside a chat turn); agents then run
   * exactly as before, just without a navigable session.
   */
  private resolveOrigin(ctx: SwarmDispatchContext): { workspace: WorkspaceId; parentSessionId: string } | null {
    const sessions = this.sessions?.()
    if (!sessions || !ctx.taskId) return null
    const parentSessionId = sessions.sessionForTask(ctx.taskId)
    if (!parentSessionId) return null
    const workspace = isWorkspaceId(ctx.workspace) ? ctx.workspace : 'code'
    return { workspace, parentSessionId }
  }

  /**
   * Give one agent its own nested session, or null when that is not possible.
   *
   * Never throws: a failure here must degrade the agent to "runs but is not
   * navigable", never abort the dispatch. The session is created with the agent's
   * task as its title so the drill-in list reads as a list of jobs.
   */
  private createAgentSession(agentId: string, role: string, task: string): string | undefined {
    const origin = this.origin
    const sessions = this.sessions?.()
    if (!origin || !sessions) return undefined
    try {
      const { sessionId } = sessions.create(origin.workspace, {
        parentSessionId: origin.parentSessionId,
        agentId,
        agentRole: role,
        title: clip(task, 60)
      })
      return sessionId
    } catch (err) {
      swallow(err, 'swarm.agent_session_create_failed', { agentId })
      return undefined
    }
  }

  private createAgent(run: SwarmRun, spec: SwarmAgentSpec & { id: string }): SwarmAgent {
    const capabilities = clampCapabilities(spec.capabilities, this.allow)
    // A scope the orchestrator wrote as an absolute or climbing path names
    // nothing in this repo. Widen it to the whole project (the most likely
    // intent) instead of leaving the sentinel in place, which would refuse every
    // write the agent attempts. Write PATHS are still checked against the
    // sentinel, so this only affects how much of the tree the agent may see.
    const scope = normalizeScope(spec.scope)
    if (scope === OUT_OF_TREE) {
      this.log('warn', `Agent ${spec.id}: scope "${String(spec.scope)}" is not inside the project — using the whole repo.`)
    }
    const role = (spec.role || 'Agent').trim().slice(0, 60)
    const task = spec.task.trim()
    const sessionId = this.createAgentSession(spec.id, role, task)
    const agent: SwarmAgent = {
      id: spec.id,
      runId: run.id,
      ...(sessionId ? { sessionId } : {}),
      role,
      task,
      scope: scope === OUT_OF_TREE ? '.' : scope,
      status: 'queued',
      dependsOn: dedupe((spec.dependsOn ?? []).filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim())).slice(0, 8),
      capabilities,
      tools: resolveTools(capabilities),
      activity: 'queued',
      steps: 0,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      filesRead: [],
      filesWritten: [],
      docCursor: this.doc?.revision ?? 0,
      docWrites: 0,
      docs: []
    }
    this.agents.set(agent.id, agent)
    this.order.push(agent.id)
    this.traces.set(agent.id, [])
    this.guidanceQueue.set(agent.id, [])
    this.emitAgent(agent)
    this.persistAgent(agent)
    return agent
  }

  /**
   * Rolling DAG dispatcher: keep up to `maxParallel` agents in flight and start
   * the next whose dependencies have all finished. Structural errors (unknown
   * dependency ids, cycles) fail their agents up front, and an agent whose
   * dependency failed is SKIPPED rather than run on a broken premise.
   */
  private schedule(batch: string[], parentSignal: AbortSignal): Promise<void> {
    const byId = new Map<string, SwarmAgent>()
    for (const id of batch) {
      const agent = this.agents.get(id)
      if (agent) byId.set(id, agent)
    }
    const pending = new Set(batch)
    const inFlight = new Set<string>()
    const outcomes = new Map<string, DagOutcome>()
    // Agents from earlier dispatches count as satisfied dependencies.
    for (const [id, agent] of this.agents) {
      if (byId.has(id)) continue
      if (agent.status === 'done') outcomes.set(id, 'done')
      else if (agent.status === 'failed' || agent.status === 'skipped') outcomes.set(id, 'failed')
      byId.set(id, agent)
    }
    const outcomeOf = (id: string): DagOutcome | undefined => outcomes.get(id)

    const fail = (id: string, status: 'failed' | 'skipped', reason: string): void => {
      const agent = this.agents.get(id)
      if (!agent) return
      this.settle(agent, status, undefined, reason)
      outcomes.set(id, 'failed')
      pending.delete(id)
    }

    // Fail closed on structure before anything runs.
    for (const id of batch) {
      const agent = byId.get(id)
      if (!agent) continue
      const unknown = unknownDeps(agent, byId)
      if (unknown.length > 0) {
        fail(id, 'failed', `unknown dependency id(s): ${unknown.join(', ')} — dependsOn must name agents in this swarm`)
      }
    }
    const nodes = batch.map((id) => byId.get(id)).filter((a): a is SwarmAgent => Boolean(a))
    for (const id of findCycles(nodes, byId)) {
      if (pending.has(id)) fail(id, 'failed', 'dependency cycle — restructure dependsOn so it forms a DAG')
    }

    return new Promise<void>((resolve) => {
      const pump = (): void => {
        // Cascade: an agent whose dependency failed never runs.
        let cascaded = true
        while (cascaded) {
          cascaded = false
          for (const id of [...pending]) {
            if (inFlight.has(id)) continue
            const agent = byId.get(id)
            if (!agent) continue
            const dep = failedDependency(agent, byId, outcomeOf)
            if (dep) {
              fail(id, 'skipped', `dependency "${dep}" failed`)
              cascaded = true
            }
          }
        }

        if (pending.size === 0 && inFlight.size === 0) {
          resolve()
          return
        }

        const limits = this.getLimits()
        const maxParallel = Math.max(1, Math.min(8, limits.maxParallel))
        while (inFlight.size < maxParallel) {
          if (parentSignal.aborted) break
          if (limits.tokenBudget > 0 && this.dispatchTokens >= limits.tokenBudget) {
            // Fail only what has NOT started. In-flight ids stay in `pending`
            // until their `.finally`, so failing the whole set killed agents that
            // were mid-stream and would settle themselves a moment later.
            for (const id of [...pending]) {
              if (!inFlight.has(id)) fail(id, 'failed', 'swarm token budget exhausted')
            }
            break
          }
          const ready = [...pending].filter((id) => {
            const agent = byId.get(id)
            return agent && !inFlight.has(id) && dagState(agent, byId, outcomeOf) === 'ready'
          })
          const next = ready[0]
          if (!next) {
            // Nothing runnable and nothing running: unschedulable residue.
            if (inFlight.size === 0 && pending.size > 0) {
              for (const id of [...pending]) fail(id, 'failed', 'unschedulable: dependencies never became runnable')
            }
            break
          }
          inFlight.add(next)
          const execution = Promise.resolve()
            .then(() => this.runAgent(next, byId, outcomes, parentSignal))
            .catch((err) => {
              const agent = this.agents.get(next)
              if (agent) this.settle(agent, 'failed', undefined, errorMessage(err))
              outcomes.set(next, 'failed')
            })
            .finally(() => {
              inFlight.delete(next)
              pending.delete(next)
              pump()
            })
          this.trackExecution(execution).catch((err: unknown) => {
            swallow(err, 'swarm.agent_execution_failed', { agentId: next })
          })
        }

        if (parentSignal.aborted && inFlight.size === 0) {
          for (const id of [...pending]) fail(id, 'failed', 'swarm cancelled')
        }
        // ONE terminal condition, reached by every path out of the loop above
        // (abort, exhausted budget, unschedulable residue). Each of those used to
        // `break` without resolving, so `swarm_dispatch` hung forever and the
        // orchestrator's turn never completed. `resolve` is idempotent, so the
        // early return at the top of `pump` costs nothing.
        if (pending.size === 0 && inFlight.size === 0) resolve()
      }
      pump()
    })
  }

  /** Run one agent to completion and record its outcome. */
  private async runAgent(
    id: string,
    byId: Map<string, SwarmAgent>,
    outcomes: Map<string, DagOutcome>,
    parentSignal: AbortSignal
  ): Promise<void> {
    const agent = this.agents.get(id)
    const run = this.run
    if (!agent || !run) return

    agent.status = 'running'
    agent.startedAt = Date.now()
    agent.activity = 'starting'
    this.emitAgent(agent)
    this.message(ORCHESTRATOR_ID, agent.id, 'dispatch', `${agent.role}: ${agent.task}`)

    const upstream = agent.dependsOn
      .map((d) => byId.get(d))
      .filter((u): u is SwarmAgent => Boolean(u))
      .map((u) => ({ role: u.role, status: u.status, summary: u.summary, filesWritten: u.filesWritten }))

    // Allocate an isolated Git worktree for this agent when the manager is wired.
    // Best-effort: a failure logs a warning but never blocks the run — agents
    // fall back to the shared project root, preserving prior behaviour.
    if (this.agentWorkspaces && run.root) {
      try {
        await this.agentWorkspaces.allocate({
          taskId: agent.id,
          agentId: agent.id,
          repositoryRoot: run.root,
          taskSlug: agent.role.slice(0, 32),
          // The agent's mapped subtree IS its write scope. Without this the
          // ownership layer resolved to an EMPTY scope — unrestricted — so it
          // never refused anything, and the pipeline's "outside the declared
          // scope" check never fired either.
          //
          // `'.'` means the whole project, which the ownership layer spells
          // `'**'`.
          allowedPaths: agent.scope && agent.scope !== '.' ? [agent.scope] : ['**']
        })
      } catch (err) {
        log.warn('worktree allocation failed — agent will use shared root', { agentId: agent.id, err })
      }
    }

    const runner = new AgentRunner(agent, this.runnerDeps(agent, run, upstreamBrief(upstream)))

    // Refine the log correlation scope with this agent's id: several agents
    // stream against the same provider and tool registry at once, and this is the
    // only thing that makes their interleaved log lines separable afterwards.
    // The correlation scope carries the agent's WORKTREE root. The builtin
    // tools resolve their working directory through the composition root's
    // resolver, which reads this scope — so the agent's file, shell, document
    // and search calls land INSIDE its own worktree, never in the user's
    // project. Without it, `deps.root` only changes the PROMPT text: the tools
    // would still write to the shared directory and two agents could still
    // overwrite each other.
    const worktreeRoot = this.agentWorkspaces?.getRecord(agent.id)?.worktreePath
    const outcome = await withCorrelation(
      {
        taskId: run.taskId || run.id,
        workspace: this.agentWorkspace(agent),
        subAgentId: agent.id,
        ...(worktreeRoot ? { worktreeRoot } : {})
      },
      () => runner.run(parentSignal)
    )

    // Update the worktree record to reflect the final outcome.
    if (this.agentWorkspaces) {
      if (outcome.status === 'done') this.agentWorkspaces.complete(agent.id)
      else this.agentWorkspaces.fail(agent.id, outcome.error ?? 'swarm agent failed')
    }

    if (outcome.status === 'done') {
      this.settle(agent, 'done', outcome.summary)
      outcomes.set(agent.id, 'done')
      this.message(agent.id, ORCHESTRATOR_ID, 'result', outcome.summary)
      // A finished agent's result belongs in the shared document, so peers
      // dispatched later inherit it without the orchestrator relaying prose.
      // Filed by the runtime, so it does NOT count as the agent's own
      // coordination — see appendDoc's `credit`.
      this.appendDoc(
        {
          author: agent.id,
          section: 'progress',
          title: `${agent.role} finished`,
          body: outcome.summary,
          refs: [...agent.filesWritten, ...agent.filesRead.slice(0, 8)]
        },
        false
      )
    } else {
      this.settle(agent, 'failed', undefined, outcome.error ?? 'failed')
      outcomes.set(agent.id, 'failed')
      this.message(agent.id, ORCHESTRATOR_ID, 'blocked', outcome.error ?? 'failed')
    }
    this.linkKnowledge(agent)
  }

  /**
   * Everything one agent's loop needs, wired to this service's observation sinks.
   *
   * Extracted so the DISPATCH path and the RESUME path build an identical runner.
   * When they were separate, a resumed agent silently lost sinks (its tool rows
   * never reached the transcript, its tokens never reached the metrics) and looked
   * broken in exactly the surface the owner had just opened.
   */
  private runnerDeps(agent: SwarmAgent, run: SwarmRun, upstream: string, resume?: string): AgentRunnerDeps {
    // Use the agent's dedicated worktree when one is allocated; fall back to
    // the shared project root so behaviour is unchanged when the manager is absent.
    const agentRoot = this.agentWorkspaces?.getRecord(agent.id)?.worktreePath ?? run.root
    return {
      provider: this.provider,
      tools: this.tools,
      root: agentRoot,
      ...(this.loopDetector ? { loopDetector: this.loopDetector } : {}),
      // A blocked agent marks its WORKSPACE blocked, so the panel shows it
      // and the integration pipeline refuses to promote it.
      ...(this.loopDetector
        ? {
            onBlocked: (agentId: string, reason: string) => {
              this.agentWorkspaces?.block(agentId, reason)
            }
          }
        : {}),
      goal: run.goal,
      maxSteps: Math.max(4, this.getLimits().maxSteps),
      ...(this.modelOptions ? { modelOptions: this.modelOptions } : {}),
      scopeBrief: this.index ? scopeBrief(this.index, agent.scope) : `YOUR SCOPE: \`${agent.scope}\` (project not mapped).`,
      upstream,
      docDigest: this.dispatchDigest(agent),
      ...(resume ? { resumeBrief: resume } : {}),
      awareness: (agentId, cursor) => this.doc?.awarenessFor(agentId, cursor) ?? null,
      guidance: (agentId) => {
        const queue = this.guidanceQueue.get(agentId)
        if (!queue || queue.length === 0) return []
        return queue.splice(0, queue.length)
      },
      onTrace: (entry) => this.pushTrace(agent.id, entry),
      onActivity: (activity, currentTool) => {
        agent.activity = activity
        if (currentTool !== undefined) agent.currentTool = currentTool
        else delete agent.currentTool
        this.emitAgent(agent)
      },
      onUsage: (usage) => this.recordUsage(agent, usage),
      onStep: (steps) => {
        agent.steps = steps
        this.emitAgent(agent)
      },
      onFiles: (read, written) => {
        agent.filesRead = read
        agent.filesWritten = written
        this.emitAgent(agent)
      },
      onCursor: (rev) => {
        agent.docCursor = rev
        this.emitAgent(agent)
      },
      onDocOpen: (docId, kind, title) => this.docOpen(agent, docId, kind, title),
      onDocDelta: (docId, text) => this.docDelta(agent, docId, text),
      onDocClose: (docId) => this.docClose(agent, docId)
    }
  }

  /** A short digest of the document handed to an agent at dispatch time. */
  private dispatchDigest(agent: SwarmAgent): string {
    if (!this.doc) return ''
    const fresh = this.doc.awarenessFor(agent.id, 0)
    if (!fresh) return ''
    agent.docCursor = fresh.rev
    return fresh.text
  }

  /**
   * Retain an execution until its entire promise chain settles. Both handlers
   * remove the same original promise; using `finally` here would create a second
   * rejecting promise that a fire-and-observe resume could leave unhandled.
   */
  private trackExecution<T>(execution: Promise<T>): Promise<T> {
    this.activeExecutions.add(execution)
    void execution.then(
      () => {
        this.activeExecutions.delete(execution)
      },
      () => {
        this.activeExecutions.delete(execution)
      }
    )
    return execution
  }

  /**
   * The signal an agent actually runs under: the calling tool's signal OR the
   * run controller, whichever aborts first. `cancel()` trips the latter.
   */
  private runSignal(toolSignal: AbortSignal): AbortSignal {
    const own = this.controller?.signal
    if (!own) return toolSignal
    return AbortSignal.any([toolSignal, own])
  }

  private settle(agent: SwarmAgent, status: 'done' | 'failed' | 'skipped', summary?: string, error?: string): void {
    // An agent settles ONCE. `cancel()` settles everything in flight, and the
    // aborted `runAgent` then reaches its own settle call — which used to
    // overwrite `failed: swarm cancelled` with `done` and record a second
    // episode for the same agent.
    if (isSettled(agent.status)) return
    agent.status = status
    agent.endedAt = Date.now()
    delete agent.currentTool
    agent.activity = status === 'done' ? 'done' : status === 'skipped' ? 'skipped' : `failed: ${clip(error ?? '', 60)}`
    if (summary !== undefined) agent.summary = summary
    if (error !== undefined) agent.error = error
    this.emitAgent(agent)
    this.persistAgent(agent)
    this.recordEpisode(agent, status)
    log.info(`agent ${agent.id} [${agent.role}] ${status} — ${agent.steps} steps, ${agent.filesWritten.length} file(s) written`)
  }

  /**
   * Record a settled agent as an episode, so what worked and what failed feeds
   * the "relevant past experience" block a later run is given. Attributed to the
   * parent task's session — an agent has no session of its own. Skipped for an
   * agent that never ran: a `skipped` node has no experience to contribute.
   */
  private recordEpisode(agent: SwarmAgent, status: 'done' | 'failed' | 'skipped'): void {
    const episodes = this.episodes?.()
    const run = this.run
    if (!episodes || !run || status === 'skipped' || !agent.startedAt) return
    const ws = this.agentWorkspace(agent)
    try {
      episodes.record({
        taskId: run.taskId || run.id,
        workspace: ws,
        scope: ws,
        goal: `[swarm:${agent.role}] ${agent.task}`,
        startedAt: agent.startedAt,
        outcome: status === 'done' ? 'end_turn' : 'error',
        stepCount: agent.steps,
        toolsUsed: agent.tools.filter((t) => !t.startsWith('swarm_')),
        filesTouched: [...agent.filesWritten],
        errors: agent.error ? [{ tool: '', message: agent.error }] : []
      })
    } catch (err) {
      report({
        code: 'swarm.episode_record_failed',
        source: 'agent',
        severity: 'warning',
        userMessage: "A swarm agent's outcome could not be recorded in the experience log.",
        error: err,
        recoverable: true,
        notify: false
      })
    }
  }

  private recordUsage(agent: SwarmAgent, usage: ProviderUsage): void {
    agent.tokensIn += usage.inputTokens ?? 0
    agent.tokensOut += usage.outputTokens ?? 0
    agent.costUsd += usage.costUsd ?? 0
    const spent = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
    this.tokensSpent += spent
    this.dispatchTokens += spent
    this.emitAgent(agent)
    this.pushMetrics()
  }

  // ── the agent's own render area ───────────────────────────────────────────
  private docOpen(agent: SwarmAgent, docId: string, kind: string, title: string): void {
    const doc: SwarmAgentDoc = {
      id: docId,
      kind: isDocKind(kind) ? kind : 'markdown',
      title: title || 'Document',
      content: '',
      done: false,
      at: Date.now()
    }
    agent.docs = [...agent.docs.filter((d) => d.id !== docId), doc].slice(-MAX_AGENT_DOCS)
    if (!this.run) return
    this.emit({ type: 'agentDoc', agentId: agent.id, docId, open: { kind: doc.kind, title: doc.title, at: doc.at } })
  }

  /**
   * Append a streamed chunk to one of the agent's live documents.
   *
   * Emits a NARROW delta rather than the whole agent. `emitAgent` clones every
   * document's full content, so streaming a 40 KB artifact in ~1 KB chunks used to
   * push tens of megabytes through the renderer fanout.
   */
  private docDelta(agent: SwarmAgent, docId: string, text: string): void {
    const doc = agent.docs.find((d) => d.id === docId)
    if (!doc || !text) return
    doc.content += text
    if (!this.run) return
    this.emit({ type: 'agentDoc', agentId: agent.id, docId, text })
  }

  private docClose(agent: SwarmAgent, docId: string): void {
    const doc = agent.docs.find((d) => d.id === docId)
    if (!doc || doc.done) return
    doc.done = true
    if (!this.run) return
    this.emit({ type: 'agentDoc', agentId: agent.id, docId, done: true })
  }

  // ── knowledge graph ───────────────────────────────────────────────────────
  /**
   * Link an agent to the graph nodes it actually touched.
   *
   * Only nodes that ALREADY exist are linked. The graph is populated
   * independently by the knowledge extractor off the tool-call stream; the swarm
   * reads it to draw the connection, and never writes a node just to make the
   * picture look connected.
   */
  private linkKnowledge(agent: SwarmAgent): void {
    const targets: Array<{ query: string; rel: SwarmKgLink['rel'] }> = [
      ...agent.filesWritten.slice(0, 12).map((p) => ({ query: basename(p), rel: 'wrote' as const })),
      ...agent.filesRead.slice(0, 12).map((p) => ({ query: basename(p), rel: 'read' as const }))
    ]
    for (const target of targets) {
      if (!this.addLinks(agent, target.query, target.rel, ['file'])) return
    }
  }

  /** Resolve `query` against the graph and link the agent to what came back.
   * Returns false when the lookup failed, so a caller in a loop stops instead of
   * reporting the same failure per file.
   */
  private addLinks(agent: SwarmAgent, query: string, rel: SwarmKgLink['rel'], types?: string[]): boolean {
    const kg = this.knowledge?.()
    const run = this.run
    if (!kg || !run || !query.trim()) return true
    if (this.links.length >= MAX_LINKS) return true
    try {
      const hits = kg.search(query, { limit: 4, ...(types ? { types } : {}) })
      for (const node of hits) {
        if (this.links.length >= MAX_LINKS) break
        // Keyed on agent + node + RELATION. Keying on the node alone meant an
        // early `read` link suppressed the later `wrote` link for the same file,
        // which is the one that matters. The Set replaces a linear scan of every
        // link recorded so far, run once per touched file.
        const key = `${agent.id}\u0000${node.id}\u0000${rel}`
        if (this.linkKeys.has(key)) continue
        this.linkKeys.add(key)
        const link: SwarmKgLink = {
          runId: run.id,
          agentId: agent.id,
          nodeId: node.id,
          nodeType: node.type,
          nodeName: node.name,
          rel,
          at: Date.now()
        }
        this.links.push(link)
        this.emit({ type: 'link', link })
      }
      return true
    } catch (err) {
      // A graph lookup failure costs a visual link, not the run.
      report({
        code: 'swarm.kg_link_failed',
        source: 'knowledge',
        severity: 'warning',
        userMessage: 'A swarm agent could not be linked to the knowledge graph.',
        error: err,
        recoverable: true,
        notify: false
      })
      return false
    }
  }

  // ── events / metrics / persistence ────────────────────────────────────────
  private metrics(): SwarmMetrics {
    const m = emptyMetrics()
    const files = { read: new Set<string>(), written: new Set<string>() }
    for (const agent of this.agents.values()) {
      m.agents++
      if (agent.status === 'running') m.running++
      else if (agent.status === 'queued') m.queued++
      else if (agent.status === 'blocked') m.blocked++
      else if (agent.status === 'done') m.done++
      else m.failed++
      m.tokensIn += agent.tokensIn
      m.tokensOut += agent.tokensOut
      m.costUsd += agent.costUsd
      for (const f of agent.filesRead) files.read.add(f)
      for (const f of agent.filesWritten) files.written.add(f)
    }
    m.docRev = this.doc?.revision ?? 0
    m.messages = this.messages.length
    m.filesRead = files.read.size
    m.filesWritten = files.written.size
    m.elapsedMs = this.startedAt ? Date.now() - this.startedAt : 0
    return m
  }

  private pushMetrics(): void {
    if (!this.run) return
    this.emit({ type: 'metrics', metrics: this.metrics() })
  }

  private message(from: string, to: string, kind: SwarmMessageKind, text: string): void {
    if (!this.run) return
    const msg: SwarmMessage = {
      id: randomUUID(),
      runId: this.run.id,
      from,
      to,
      kind,
      text: clip(text, 600),
      at: Date.now()
    }
    this.messages.push(msg)
    if (this.messages.length > MAX_MESSAGES) this.messages.splice(0, this.messages.length - MAX_MESSAGES)
    this.emit({ type: 'message', message: msg })
    try {
      this.store?.saveMessage(msg)
    } catch (err) {
      // The live log is authoritative; a persistence miss costs post-restart
      // history, not correctness ??? but it is still counted.
      swallow(err, 'swarm.message_persist_failed', { kind: msg.kind })
    }
  }

  private pushTrace(agentId: string, entry: SwarmTraceEntry): void {
    // Same rationale as `emitAgent`: a trace line arriving after `clear()` must
    // not re-create a trace buffer for an agent the panel has already dropped.
    if (!this.run) return
    const list = this.traces.get(agentId) ?? []
    list.push(entry)
    if (list.length > MAX_TRACE) list.splice(0, list.length - MAX_TRACE)
    this.traces.set(agentId, list)
    // PERSIST before emitting. The in-memory buffer is bounded (MAX_TRACE) and
    // dies with the process, so it used to be possible to lose everything an agent
    // reasoned and did — `kind: 'thought'` rows included — to a restart or to a
    // long-running agent simply overflowing the cap. The row write is what makes
    // the drill-in transcript durable.
    try {
      this.store?.appendTrace(this.run.id, agentId, entry)
    } catch (err) {
      // The live buffer above is authoritative for this session; a persistence
      // miss costs restore fidelity, not correctness. Counted, never thrown.
      swallow(err, 'swarm.trace_persist_failed', { agentId })
    }
    this.emit({ type: 'trace', agentId, entry })
  }

  private log(level: SwarmLogEntry['level'], text: string): void {
    const entry: SwarmLogEntry = { at: Date.now(), level, text }
    this.logLines.push(entry)
    if (this.logLines.length > MAX_LOG) this.logLines.splice(0, this.logLines.length - MAX_LOG)
    this.emit({ type: 'log', entry })
  }

  private touchRun(): void {
    if (!this.run) return
    this.run.updatedAt = Date.now()
    this.emit({ type: 'run', run: { ...this.run } })
    try {
      this.store?.saveRun(this.run)
    } catch (err) {
      // Reported loudly once at run creation; a later miss is counted, not toasted.
      swallow(err, 'swarm.run_persist_failed', { status: this.run.status })
    }
  }

  private persistAgent(agent: SwarmAgent): void {
    try {
      this.store?.saveAgent(agent)
    } catch (err) {
      // Same rationale as touchRun: the live state is authoritative.
      swallow(err, 'swarm.agent_persist_failed', { agentId: agent.id })
    }
  }

  /**
   * The workspace a subagent belongs to — the one whose MASTER launched it.
   *
   * Derived from the agent's own nested session id (`ws:<workspace>-<uuid>`),
   * which is stamped at creation and persisted, so it is correct for a live
   * dispatch, for a later dispatch in the same run, AND for an agent restored
   * after a restart. Falls back to the current dispatch origin, then 'code' — and
   * that last fallback is only ever hit by a run with no session service wired
   * (tests), never on a real owner surface.
   *
   * This is what routes a subagent's rows into the timeline of the workspace that
   * actually launched it. It used to be hardcoded 'code', so a subagent launched
   * from assistant/telegram was invisible in that workspace and surfaced
   * in Code instead — the exact bug in the screenshots.
   */
  private agentWorkspace(agent: SwarmAgent): WorkspaceId {
    // An unparseable session id falls back to the RUN's origin rather than
    // defaulting to a workspace: `parseSessionWorkspace` no longer invents
    // 'assistant' for garbage, so a malformed id attributes the agent's rows to
    // whoever actually launched the run.
    if (agent.sessionId) {
      const fromSession = parseSessionWorkspace(agent.sessionId)
      if (fromSession) return fromSession
    }
    return this.origin?.workspace ?? 'code'
  }

  private emitAgent(agent: SwarmAgent): void {
    // Guard FIRST. An agent aborted by `clear()` can still emit once as its
    // stream unwinds, and emitting before this check resurrected a cleared agent
    // in the panel with no run to attach it to.
    if (!this.run) return
    this.emit({ type: 'agent', agent: clone(agent) })
    // Mirror onto the shared agent stream so the existing integrations keep
    // working unchanged: the launching workspace's inline timeline rows, the
    // embedded browser's per-agent view reclamation, and the background-activity
    // monitor all key off `agent:event`.
    //
    // Tagged with the LAUNCHING workspace (not a hardcoded 'code'), so the
    // subagent row appears in the timeline of the workspace whose master
    // dispatched it and the drill-in breadcrumb reads that workspace.
    //
    // Only on a STATUS or TOOL change. `emitAgent` also fires on every token of
    // usage and every activity tick, and mirroring all of those would push
    // thousands of IPC frames per run through the renderer fanout for rows that
    // render identically.
    const stamp = `${agent.status}:${agent.activity}`
    if (this.lastMirror.get(agent.id) === stamp) return
    this.lastMirror.set(agent.id, stamp)
    const mirrorTaskId = this.run.taskId || this.run.id
    const mirrorWorkspace = this.agentWorkspace(agent)
    this.bus.emit('agent:event', {
      type: 'subagent',
      taskId: mirrorTaskId,
      workspace: mirrorWorkspace,
      // Attribute the row to the MASTER's session. `subagent` opens a timeline
      // task, so an unattributed one would materialize a phantom row in whichever
      // session of the workspace happens to be on screen. Only for the workspaces
      // that multiplex sessions — matching what the orchestrator stamps — so the
      // channel views' workspace-wide activity strips are unaffected.
      ...this.mirrorSessionStamp(mirrorTaskId, mirrorWorkspace),
      subAgentId: agent.id,
      role: agent.role,
      title: clip(agent.task, 64),
      status: legacyStatus(agent.status),
      detail: agent.activity,
      // `toolName` is deliberately OMITTED. AgentControlCoordinator treats it as
      // "this agent is driving the workspace's shared surfaces" and reveals the
      // Code workspace's own browser pane — but a swarm agent drives its OWN
      // isolated view (`code#<agentId>`), so that reveal would yank the user to a
      // pane showing an unrelated page. The agent's live tool is in the Swarm
      // panel, which knows about the scoping.
      ...(agent.error ? { error: agent.error } : {})
    })
  }

  /**
   * The `sessionId` stamp for a mirrored subagent row: the master chat session the
   * dispatching task is bound to.
   *
   * Resolved from live runtime state (`sessionForTask`) rather than reconstructed
   * from a key, and gated on {@link MULTI_SESSION_WORKSPACES} so it matches exactly
   * what `Orchestrator.emit` stamps. Best-effort by design — an absent stamp means
   * "render as before", never "hide", so a missing session lookup degrades to the
   * previous behaviour instead of dropping the row.
   */
  private mirrorSessionStamp(taskId: string, workspace: WorkspaceId): { sessionId?: string } {
    if (!MULTI_SESSION_WORKSPACES.has(workspace)) return {}
    try {
      const sessionId = this.sessions?.()?.sessionForTask(taskId)
      return sessionId ? { sessionId } : {}
    } catch (err) {
      swallow(err, 'swarm.mirror_session_lookup_failed', { taskId }, 'debug')
      return {}
    }
  }

  private emit(event: SwarmEvent): void {
    this.bus.emit('swarm:event', event)
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────
function clone(agent: SwarmAgent): SwarmAgent {
  return {
    ...agent,
    dependsOn: [...agent.dependsOn],
    capabilities: [...agent.capabilities],
    tools: [...agent.tools],
    filesRead: [...agent.filesRead],
    filesWritten: [...agent.filesWritten],
    docs: agent.docs.map((d) => ({ ...d }))
  }
}

/** Map a swarm status onto the legacy `subagent` event enum. */
function legacyStatus(status: SwarmAgent['status']): 'spawned' | 'working' | 'blocked' | 'completed' | 'failed' {
  switch (status) {
    case 'queued':
      return 'spawned'
    case 'running':
      return 'working'
    case 'blocked':
      return 'blocked'
    case 'done':
      return 'completed'
    default:
      return 'failed'
  }
}

function isDocKind(v: string): v is SwarmAgentDoc['kind'] {
  return v === 'markdown' || v === 'html' || v === 'svg' || v === 'mermaid' || v === 'code'
}

function basename(p: string): string {
  const parts = (p || '').split(/[\\/]/)
  return parts[parts.length - 1] ?? p
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)]
}

function clip(s: string, max: number): string {
  const one = (s || '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
