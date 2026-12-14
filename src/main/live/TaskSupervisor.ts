import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentEvent, ChatMessage, WorkspaceId } from '@shared/types'
import { createLogger, logEvent } from '@shared/logger'
import { redactSecretsInText } from '../security/EnvScrubber'
import { withCorrelation, pinnedProjectRoot, type SandboxPolicy } from '../core/correlation'
import { agentPrivateDir, sharedArtifactDir } from '../agent/agentWorkspace'
import type {
  IEventBus,
  ILiveRunHooks,
  IMemoryService,
  IOrchestrator,
  ISessionService,
  IToolRegistry,
  LivePromptParts,
  LiveRunRef
} from '../contracts'
import {
  formatDuration,
  isTerminalStatus,
  stallReason,
  type AnswerSource,
  type LiveEventBody,
  type LiveGrant,
  type LiveTaskEvent
} from './events'
import { mainMayUse, workerMayUse, MAIN_DIRECT_TOOLS } from './policy'
import { buildCapabilityManifest, mainAssistantPrompt, workerPrompt } from './prompts'
import { resourceLabel, type ResourceBroker } from './ResourceBroker'
import type { LiveTaskView, TaskStore } from './TaskStore'

const log = createLogger('live:supervisor')

/** Background tasks allowed to run at once (a wait queue is not a feature here:
 *  the main assistant is told to cancel or wait, which the owner can hear). */
const DEFAULT_MAX_CONCURRENT = 6

/** Tool calls that produce their own structured events, or none worth logging. */
const NO_ACTIVITY_TOOLS: ReadonlySet<string> = new Set(['report_progress', 'ask_parent', 'load_tools', 'write_todos'])

/** Longest report kept verbatim on a COMPLETED event. */
const MAX_REPORT_CHARS = 8_000

/**
 * A running task that shows no sign of life for this long is reported STALLED,
 * once per quiet spell. A sign of life is a streamed token or thought, a tool
 * call or result, or a report. Waiting for the owner's answer or for a shared
 * engine is not a stall: the task's status already says what it waits for.
 */
const DEFAULT_STALL_AFTER_MS = 120_000
/** How often the watchdog looks at the running tasks. */
const DEFAULT_WATCHDOG_MS = 10_000
/** Tool names remembered per run for status lines. */
const RECENT_TOOLS = 6

export interface TaskSupervisorDeps {
  store: TaskStore
  broker: ResourceBroker
  bus: IEventBus
  orchestrator: IOrchestrator
  session: ISessionService
  memory: IMemoryService
  tools: IToolRegistry
  /** The live shared project root (the pinned root wins inside a run). */
  getProjectRoot: () => string
  /** Home directory — a project root equal to it means "no project open". */
  homeDir: string
  /** Per-workspace data folders (readable by that workspace's tasks). */
  workspaceDataDir: (ws: WorkspaceId) => string
  /** A task's private folder / the session's shared folder. Default: the agent
   *  data area layout (agentWorkspace.ts). Injectable so tests never touch ~/. */
  privateDirFor?: (ws: WorkspaceId, sessionId: string, agentId: string) => string
  sharedDirFor?: (ws: WorkspaceId, sessionId: string) => string
  maxConcurrent?: number
  /** Clock (injectable for tests). */
  now?: () => number
  /** No sign of life for this long = STALLED. Default {@link DEFAULT_STALL_AFTER_MS}. */
  stallAfterMs?: number
  /** Watchdog period. 0 = no timer (tests drive {@link TaskSupervisor.checkStalls}). */
  watchdogMs?: number
}

export interface DelegateInput {
  /** The delegating run's memory key (the main conversation). */
  conversationKey: string
  workspace: WorkspaceId
  /** The delegating run's task id (to find its session). */
  parentRunId: string
  goal: string
  context?: string
  title?: string
  grants: LiveGrant[]
}

export type DelegateResult = { ok: true; view: LiveTaskView; notes: string[] } | { ok: false; error: string }

interface ActiveRun {
  runId: string
  taskId: string
  controller: AbortController
  /** Steering instructions waiting for the worker's next step. */
  guidance: string[]
  /** Text streamed since the last tool call — the final report once the run ends. */
  text: string
  lastError?: string
  ended: boolean
  cancelReason?: string
  interruptedBy?: string
  startedAt: number
  pulse: RunPulse
}

/**
 * What a running worker is doing RIGHT NOW, folded from its own agent events.
 *
 * This is what makes "it's working" a checked statement. Before it, a task was
 * "running" from the moment it started until its run ended — so a worker that sat
 * for minutes behind a model that kept timing out looked exactly like one that
 * was busy, and the voice assistant told the owner it was working.
 */
interface RunPulse {
  /** Tools started and not yet finished (tool id → name), oldest first. */
  tools: Map<string, string>
  /** When the current wait began: the newest tool's start, or the model call's. */
  since: number
  /** The model is streaming its answer (a token or thought arrived since the last step). */
  streaming: boolean
  /** Tool calls so far in this run. */
  calls: number
  /** Last sign of life. */
  lastSignAt: number
  /** Provider retries while waiting for the current model answer. */
  retries: number
  /** The latest provider notice during that wait. */
  notice?: string
  /** Set when the watchdog reported the current quiet spell; cleared by a sign of life. */
  stalledAt?: number
  /** Recent tool names, newest last. */
  recent: string[]
}

interface PendingQuestion {
  taskId: string
  questionId: string
  resolve: (answer: string, by: AnswerSource) => void
  cancel: (reason: string) => void
}

export type AskOutcome = { answered: true; answer: string; by: AnswerSource } | { answered: false; reason: string }

/**
 * Runs delegated background tasks and is the live runtime's hook into the
 * Orchestrator (prompts, tool policy, steering).
 *
 * A task is an Orchestrator run in `live: worker` mode, detached from the turn
 * that delegated it — the main conversation never awaits it, and cutting the
 * owner's speech off (barge-in) never cancels it. Its lifecycle, findings and
 * questions are appended to the TaskStore as structured events; nothing it says
 * reaches the owner except through the main assistant.
 */
export class TaskSupervisor implements ILiveRunHooks {
  private readonly runs = new Map<string, ActiveRun>()
  private readonly activeByTask = new Map<string, string>()
  private readonly pending = new Map<string, PendingQuestion>()
  /** The sandbox each task's CURRENT run was started with (what its prompt describes). */
  private readonly sandboxes = new Map<string, SandboxPolicy>()
  private readonly unsub: () => void
  private readonly now: () => number
  private watchdog: ReturnType<typeof setInterval> | null = null
  private shuttingDown = false

  constructor(private readonly deps: TaskSupervisorDeps) {
    this.now = deps.now ?? Date.now
    this.unsub = deps.bus.on('agent:event', (raw) => this.onAgentEvent(raw))
  }

  /** Boot: tasks that were running when the process died are marked interrupted. */
  init(): LiveTaskView[] {
    const recovered = this.deps.store.recoverInterrupted()
    if (recovered.length) log.info(`marked ${recovered.length} background task(s) interrupted by the restart`)
    return recovered
  }

  // ── delegation ────────────────────────────────────────────────────────────

  delegate(input: DelegateInput): DelegateResult {
    if (this.shuttingDown) return { ok: false, error: 'Codexa is shutting down; no new tasks can start.' }
    const goal = input.goal.trim()
    if (!goal) return { ok: false, error: 'Give the task a goal: a complete brief of what to do.' }
    const max = this.deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT
    if (this.activeByTask.size >= max) {
      return {
        ok: false,
        error: `${this.activeByTask.size} tasks are already running (the limit is ${max}). Cancel one or wait for one to finish.`
      }
    }
    const parentSessionId = this.deps.session.sessionForTask(input.parentRunId)
    if (!parentSessionId) return { ok: false, error: 'This conversation has no session to attach a task to.' }

    const notes: string[] = []
    const projectRoot = pinnedProjectRoot() ?? this.deps.getProjectRoot()
    const projectOpen = Boolean(projectRoot) && path.resolve(projectRoot) !== path.resolve(this.deps.homeDir)
    let grants = input.grants
    if (grants.includes('project_write') && !projectOpen) {
      grants = grants.filter((g) => g !== 'project_write')
      notes.push('project_write was ignored: no project folder is open.')
    }
    const ordinal = this.deps.store.nextOrdinal(input.conversationKey)
    const taskId = randomUUID()
    const title = (input.title?.trim() || deriveTitle(goal)).slice(0, 60)
    const sandbox = this.sandboxFor(input.workspace, parentSessionId, ordinal, taskId, grants, projectOpen ? projectRoot : undefined)

    let sessionId: string | undefined
    try {
      sessionId = this.deps.session.create(input.workspace, {
        parentSessionId,
        agentId: `task-${ordinal}`,
        agentRole: 'background task',
        title: `Task ${ordinal}: ${title}`
      }).sessionId
    } catch (err) {
      log.warn('could not create the task session', err)
      return { ok: false, error: 'Could not create a session for the task.' }
    }

    const view = this.deps.store.create({
      taskId,
      ordinal,
      conversationKey: input.conversationKey,
      workspace: input.workspace,
      title,
      goal,
      sessionId,
      parentSessionId,
      grants,
      root: sandbox.root,
      createdAt: Date.now()
    })
    const brief = briefFor(view, input.context)
    this.startRun(view, brief, sandbox, projectOpen ? projectRoot : undefined, 'started')
    logEvent('live', 'task_delegated', { ordinal, grants: grants.join(',') || 'default' })
    return { ok: true, view: this.deps.store.view(taskId) ?? view, notes }
  }

  /** Continue a finished/interrupted task with a new instruction (same worker conversation). */
  private resume(view: LiveTaskView, instruction: string): void {
    const projectRoot = pinnedProjectRoot() ?? this.deps.getProjectRoot()
    const projectOpen = Boolean(projectRoot) && path.resolve(projectRoot) !== path.resolve(this.deps.homeDir)
    const sandbox = this.sandboxFor(
      view.workspace,
      view.parentSessionId ?? view.conversationKey,
      view.ordinal,
      view.taskId,
      view.grants,
      projectOpen ? projectRoot : undefined
    )
    this.deps.store.append(view.taskId, { type: 'RESUMED', instruction })
    const memKey = workerMemKey(view)
    const hasHistory = (this.deps.memory.recall(memKey)?.length ?? 0) > 0
    // After a restart the worker's live window is empty; give it the record instead
    // of pretending it remembers.
    const prompt = hasHistory ? instruction : `${synopsisFor(this.deps.store.view(view.taskId) ?? view)}\n\nNEW INSTRUCTION: ${instruction}`
    this.startRun(view, prompt, sandbox, projectOpen ? projectRoot : undefined, 'resumed')
  }

  private startRun(
    view: LiveTaskView,
    prompt: string,
    sandbox: SandboxPolicy,
    projectRoot: string | undefined,
    how: 'started' | 'resumed'
  ): void {
    const sessionId = view.sessionId
    if (!sessionId) {
      this.deps.store.append(view.taskId, { type: 'FAILED', error: 'the task has no session' })
      log.warn(`task #${view.ordinal} "${view.title}" could not start: it has no session`)
      return
    }
    const runId = randomUUID()
    const controller = new AbortController()
    this.sandboxes.set(view.taskId, sandbox)
    const now = this.now()
    const run: ActiveRun = {
      runId,
      taskId: view.taskId,
      controller,
      guidance: [],
      text: '',
      ended: false,
      startedAt: now,
      pulse: { tools: new Map(), since: now, streaming: false, calls: 0, lastSignAt: now, retries: 0, recent: [] }
    }
    this.runs.set(runId, run)
    this.activeByTask.set(view.taskId, runId)
    this.armWatchdog()
    log.info(`task #${view.ordinal} "${view.title}" ${how}`, { grants: view.grants.join(',') || 'default', run: runId.slice(0, 8) })
    const memKey = workerMemKey(view)
    const userTurn: ChatMessage = { role: 'user', content: prompt }
    this.deps.session.bindTask(runId, sessionId)
    const ref = this.deps.session.append(sessionId, userTurn)
    this.deps.memory.remember(memKey, userTurn, ref || undefined)

    const ensureDirs = Promise.all(
      sandbox.writeRoots.map((dir) =>
        mkdir(dir, { recursive: true }).catch((err: unknown) => {
          log.warn('could not create a task folder', { dir, err })
        })
      )
    )

    const settled = ensureDirs.then(() => {
      if (controller.signal.aborted) return
      return withCorrelation(
        {
          taskId: runId,
          workspace: view.workspace,
          subAgentId: `task-${view.ordinal}`,
          ...(projectRoot ? { projectRoot } : {}),
          sandbox
        },
        () =>
          this.deps.orchestrator.run({
            taskId: runId,
            workspace: view.workspace,
            prompt,
            signal: controller.signal,
            memoryKey: memKey,
            sessionId,
            live: { role: 'worker', liveTaskId: view.taskId }
          })
      )
    })
    void settled
      .catch((err: unknown) => {
        run.lastError = err instanceof Error ? err.message : String(err)
        log.warn('background task run threw', { ordinal: view.ordinal, err: run.lastError })
      })
      .finally(() => {
        const reason = controller.signal.aborted ? 'cancelled' : 'error'
        // Cancellation during directory setup never enters Orchestrator.run,
        // so it cannot emit the usual terminal event to release this binding.
        if (!run.ended && this.deps.session.sessionForTask?.(runId) === sessionId) {
          this.deps.bus.emit('agent:event', { type: 'done', taskId: runId, workspace: view.workspace, reason })
        }
        this.onRunEnded(run, reason)
      })
  }

  private sandboxFor(
    workspace: WorkspaceId,
    parentSessionId: string,
    ordinal: number,
    taskId: string,
    grants: readonly LiveGrant[],
    projectRoot: string | undefined
  ): SandboxPolicy {
    const privateDir = (this.deps.privateDirFor ?? agentPrivateDir)(workspace, parentSessionId, `task-${ordinal}-${taskId.slice(0, 8)}`)
    const shared = (this.deps.sharedDirFor ?? sharedArtifactDir)(workspace, parentSessionId)
    const root = grants.includes('project_write') && projectRoot ? projectRoot : privateDir
    const writeRoots = unique([root, privateDir, shared])
    const readRoots = unique([projectRoot ?? '', this.deps.workspaceDataDir(workspace)]).filter(
      (r) => r && !writeRoots.includes(r)
    )
    return { root, writeRoots, readRoots }
  }

  // ── run lifecycle (from the agent event stream) ──────────────────────────

  private onAgentEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return
    const run = this.runs.get(ev.taskId)
    if (!run) return
    const p = run.pulse
    switch (ev.type) {
      case 'text_delta':
        run.text += ev.text
        this.modelIsWriting(run)
        break
      case 'thought':
        this.modelIsWriting(run)
        break
      case 'tool_call': {
        run.text = ''
        const now = this.now()
        this.signOfLife(run, now)
        p.tools.set(ev.toolId, ev.name)
        p.since = now
        p.streaming = false
        p.retries = 0
        p.notice = undefined
        p.calls += 1
        p.recent = [...p.recent, ev.name].slice(-RECENT_TOOLS)
        if (!NO_ACTIVITY_TOOLS.has(ev.name)) {
          const summary = summarizeToolInput(ev.name, ev.input)
          this.deps.store.append(run.taskId, { type: 'ACTIVITY', tool: ev.name, summary })
          log.info(`${this.label(run.taskId)} → ${ev.name}${summary ? ` (${summary})` : ''}`)
        }
        break
      }
      case 'tool_result': {
        run.text = ''
        const now = this.now()
        this.signOfLife(run, now)
        const name = p.tools.get(ev.toolId)
        p.tools.delete(ev.toolId)
        if (p.tools.size === 0) {
          // Every tool of the step is back: the task now waits for the model again.
          p.since = now
          p.streaming = false
        }
        if (ev.isError && name && !NO_ACTIVITY_TOOLS.has(name)) {
          log.info(`${this.label(run.taskId)} ✗ ${name} failed: ${firstLine(ev.result, 200)}`)
        }
        break
      }
      case 'notice': {
        // Provider trouble while the task waits for the model (a timeout, a 429, a
        // failing host) is WHY it is not moving, so it belongs in its status line.
        const text = ev.text.replace(/\s+/g, ' ').trim()
        if (p.tools.size === 0) {
          if (/retrying/i.test(text)) p.retries += 1
          p.notice = clip(text, 200)
        }
        const line = `${this.label(run.taskId)}: ${clip(text, 300)}`
        if (ev.level === 'warn') log.warn(line)
        else log.info(line)
        break
      }
      case 'error':
        run.lastError = ev.message
        break
      case 'done':
        this.onRunEnded(run, ev.reason)
        break
      default:
        break
    }
  }

  /** A streamed token or thought: the model is answering (the wait is over). */
  private modelIsWriting(run: ActiveRun): void {
    const now = this.now()
    this.signOfLife(run, now)
    const p = run.pulse
    if (p.tools.size === 0 && !p.streaming) {
      p.streaming = true
      p.since = now
      p.retries = 0
      p.notice = undefined
    }
  }

  /** Record a sign of life; the first one after a STALLED spell is recorded as recovery. */
  private signOfLife(run: ActiveRun, now = this.now()): void {
    const p = run.pulse
    if (p.stalledAt !== undefined) {
      const stalledMs = now - p.lastSignAt
      p.stalledAt = undefined
      this.deps.store.append(run.taskId, { type: 'RECOVERED', stalledMs })
      log.info(`${this.label(run.taskId)} is moving again after ${formatDuration(stalledMs)} without progress`)
    }
    p.lastSignAt = now
  }

  private onRunEnded(run: ActiveRun, reason: string): void {
    if (run.ended) return
    run.ended = true
    this.runs.delete(run.runId)
    if (this.activeByTask.get(run.taskId) === run.runId) {
      this.activeByTask.delete(run.taskId)
      this.sandboxes.delete(run.taskId)
    }
    this.deps.broker.releaseAll(run.runId)
    for (const [qid, q] of [...this.pending]) {
      if (q.taskId === run.taskId) {
        this.pending.delete(qid)
        q.cancel('the task ended before anyone answered')
      }
    }
    this.disarmWatchdogIfIdle()
    const view = this.deps.store.view(run.taskId)
    if (!view || isTerminalStatus(view.status)) return
    const text = run.text.trim()
    let body: LiveEventBody
    if (run.interruptedBy) body = { type: 'INTERRUPTED', reason: run.interruptedBy }
    else if (reason === 'end_turn') body = { type: 'COMPLETED', report: clip(text || 'Finished without writing a report.', MAX_REPORT_CHARS) }
    else if (reason === 'cancelled') body = { type: 'CANCELLED', ...(run.cancelReason ? { reason: run.cancelReason } : {}) }
    else body = { type: 'FAILED', error: failureText(reason, run.lastError, text) }
    this.deps.store.append(run.taskId, body)

    const who = `task #${view.ordinal} "${view.title}"`
    const took = formatDuration(this.now() - run.startedAt)
    const calls = `${run.pulse.calls} tool call${run.pulse.calls === 1 ? '' : 's'}`
    if (body.type === 'COMPLETED') log.info(`${who} finished in ${took} (${calls})`)
    else if (body.type === 'FAILED') log.warn(`${who} FAILED after ${took} (${calls}): ${clip(body.error.replace(/\s+/g, ' '), 300)}`)
    else if (body.type === 'CANCELLED') log.info(`${who} cancelled after ${took}${body.reason ? `: ${body.reason}` : ''}`)
    else if (body.type === 'INTERRUPTED') log.info(`${who} interrupted after ${took}: ${body.reason}`)
  }

  // ── the stall watchdog ────────────────────────────────────────────────────

  /**
   * Report every running task that has shown no sign of life for too long —
   * ONCE per quiet spell, as a STALLED event the voice assistant sees in its
   * TASKS block and the narrator can mention. Run by a timer while any task
   * runs; public so tests can drive it with an injected clock.
   */
  checkStalls(): void {
    const now = this.now()
    const after = this.deps.stallAfterMs ?? DEFAULT_STALL_AFTER_MS
    for (const run of this.runs.values()) {
      const p = run.pulse
      if (run.ended || p.stalledAt !== undefined) continue
      const idle = now - p.lastSignAt
      if (idle < after) continue
      const view = this.deps.store.view(run.taskId)
      // Waiting for the owner's answer or for a shared engine is not a stall: the
      // status already says so, and ending that wait is someone else's move.
      if (!view || view.status !== 'running') continue
      p.stalledAt = now
      const tool = newestTool(p)
      const body: Extract<LiveEventBody, { type: 'STALLED' }> = tool
        ? { type: 'STALLED', waitingOn: 'tool', tool, idleMs: idle }
        : {
            type: 'STALLED',
            waitingOn: 'model',
            idleMs: idle,
            ...(p.retries > 0 ? { retries: p.retries } : {}),
            ...(p.notice ? { detail: p.notice } : {})
          }
      this.deps.store.append(run.taskId, body)
      log.warn(`task #${view.ordinal} "${view.title}": ${stallReason(body)}${p.notice ? ` (last notice: ${p.notice})` : ''}`)
    }
    this.pruneOrphans()
  }

  /**
   * Sweep `sandboxes` and `pending` maps for entries whose task no longer has
   * an active run (e.g. after an abort or crash path that bypassed normal
   * teardown), preventing leaked SandboxPolicy / PendingQuestion references.
   */
  pruneOrphans(): { sandboxes: number; pending: number } {
    let sandboxes = 0
    for (const taskId of [...this.sandboxes.keys()]) {
      if (!this.activeByTask.has(taskId)) {
        this.sandboxes.delete(taskId)
        sandboxes++
      }
    }
    let pending = 0
    for (const [qid, q] of [...this.pending]) {
      const view = this.deps.store.view(q.taskId)
      if (!this.activeByTask.has(q.taskId) || !view || isTerminalStatus(view.status)) {
        this.pending.delete(qid)
        q.cancel('the task is no longer running')
        pending++
      }
    }
    return { sandboxes, pending }
  }

  private armWatchdog(): void {
    const every = this.deps.watchdogMs ?? DEFAULT_WATCHDOG_MS
    if (this.watchdog || every <= 0) return
    this.watchdog = setInterval(() => {
      try {
        this.checkStalls()
      } catch (err) {
        log.warn('stall check failed', err)
      }
    }, every)
    // Never the reason the process stays alive.
    if (typeof this.watchdog.unref === 'function') this.watchdog.unref()
  }

  private disarmWatchdogIfIdle(): void {
    if (this.runs.size > 0 || !this.watchdog) return
    clearInterval(this.watchdog)
    this.watchdog = null
  }

  /** The active run of a task, if it has one. */
  private activeRun(taskId: string): ActiveRun | undefined {
    const runId = this.activeByTask.get(taskId)
    const run = runId ? this.runs.get(runId) : undefined
    return run && !run.ended ? run : undefined
  }

  /** "task #3" — how the logs name a task. */
  private label(taskId: string): string {
    const v = this.deps.store.view(taskId)
    return v ? `task #${v.ordinal}` : 'a background task'
  }

  /**
   * What a RUNNING task is doing right now, in one line: the tool it is running,
   * or how long it has waited for the model (and whether the provider is
   * failing), or that the model is writing — then how much it has done so far.
   * Undefined when the task has no active run, or waits on someone else (its
   * status already says what for).
   */
  liveness(taskId: string): string | undefined {
    const run = this.activeRun(taskId)
    const view = this.deps.store.view(taskId)
    if (!run || !view || view.status !== 'running') return undefined
    const now = this.now()
    const p = run.pulse
    const tool = newestTool(p)
    let doing: string
    if (tool) {
      doing = `using ${tool}${p.tools.size > 1 ? ` and ${p.tools.size - 1} more` : ''} (${formatDuration(now - p.since)})`
    } else if (p.streaming) {
      doing = 'the model is writing its next step'
    } else {
      doing = `waiting for the model (${formatDuration(now - p.since)})`
      if (p.retries > 0) doing += `; the provider failed ${p.retries === 1 ? 'once' : `${p.retries} times`} and is retrying`
    }
    const idle = now - p.lastSignAt
    const quiet =
      p.stalledAt !== undefined || idle >= (this.deps.stallAfterMs ?? DEFAULT_STALL_AFTER_MS)
        ? `NO PROGRESS for ${formatDuration(idle)} — `
        : ''
    const done = `${p.calls} tool call${p.calls === 1 ? '' : 's'} in ${formatDuration(now - run.startedAt)}`
    return `${quiet}${doing} · ${done}`
  }

  // ── worker tools ──────────────────────────────────────────────────────────

  /** The live task a worker run belongs to (tools receive the run id as `__taskId`). */
  taskForRun(runId: string): LiveTaskView | undefined {
    const run = this.runs.get(runId)
    return run ? this.deps.store.view(run.taskId) : undefined
  }

  /** report_progress: append a structured fact. */
  report(runId: string, body: LiveEventBody): LiveTaskEvent | { error: string } {
    const run = this.runs.get(runId)
    if (!run) return { error: 'report_progress is only available inside a background task.' }
    const e = this.deps.store.append(run.taskId, body)
    if (e) log.info(`${this.label(run.taskId)} · ${clip(eventLine(e).replace(/\s+/g, ' '), 200)}`)
    return e ?? { error: 'the task is gone' }
  }

  /** ask_parent: record the question and wait (no timeout) for an answer. */
  ask(runId: string, question: string, opts: { options?: string[]; why?: string }, signal: AbortSignal): Promise<AskOutcome> {
    const run = this.runs.get(runId)
    if (!run) return Promise.resolve({ answered: false, reason: 'ask_parent is only available inside a background task.' })
    const view = this.deps.store.view(run.taskId)
    if (view?.pendingQuestion) {
      return Promise.resolve({ answered: false, reason: 'You already have a question waiting. Wait for its answer first.' })
    }
    const questionId = randomUUID().slice(0, 8)
    return new Promise<AskOutcome>((resolve) => {
      let settled = false
      const finish = (outcome: AskOutcome): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        this.pending.delete(questionId)
        resolve(outcome)
      }
      const onAbort = (): void => {
        finish({ answered: false, reason: 'the task was stopped before anyone answered' })
      }
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(questionId, {
        taskId: run.taskId,
        questionId,
        resolve: (answer, by) => finish({ answered: true, answer, by }),
        cancel: (reason) => finish({ answered: false, reason })
      })
      this.deps.store.append(run.taskId, {
        type: 'QUESTION',
        questionId,
        question,
        ...(opts.options?.length ? { options: opts.options } : {}),
        ...(opts.why ? { why: opts.why } : {})
      })
      // The question itself is the owner's business; the log only says one is open.
      log.info(`${this.label(run.taskId)} asked the voice assistant a question and is waiting for the answer`)
    })
  }

  // ── main-assistant task controls ─────────────────────────────────────────

  answer(conversationKey: string, ref: unknown, answer: string, by: AnswerSource = 'main'): { ok: true; text: string } | { ok: false; error: string } {
    const view = this.deps.store.resolve(conversationKey, ref)
    if (!view) return { ok: false, error: `No task ${String(ref)} in this conversation. check_tasks lists them.` }
    const q = view.pendingQuestion
    if (!q) return { ok: false, error: `Task ${view.ordinal} has no open question. To change what it is doing, use steer_task.` }
    const text = answer.trim()
    if (!text) return { ok: false, error: 'Give the answer text.' }
    this.deps.store.append(view.taskId, { type: 'ANSWERED', questionId: q.questionId, answer: text, by })
    const pending = this.pending.get(q.questionId)
    if (pending) {
      // The time spent waiting for the answer was not the worker being stuck.
      const run = this.activeRun(view.taskId)
      if (run) this.signOfLife(run)
      pending.resolve(text, by)
      log.info(`task #${view.ordinal} got its answer (from ${by === 'owner' ? 'the owner' : 'the voice assistant'})`)
      return { ok: true, text: `Answered task ${view.ordinal}; it is continuing.` }
    }
    // The question outlived its run (a restart): resume the task with the answer.
    this.resume(view, `The answer to your question "${q.question}" is: ${text}`)
    return { ok: true, text: `Task ${view.ordinal} was not running any more; it has been resumed with your answer.` }
  }

  steer(conversationKey: string, ref: unknown, instruction: string): { ok: true; text: string } | { ok: false; error: string } {
    const view = this.deps.store.resolve(conversationKey, ref)
    if (!view) return { ok: false, error: `No task ${String(ref)} in this conversation. check_tasks lists them.` }
    const text = instruction.trim()
    if (!text) return { ok: false, error: 'Give the instruction.' }
    const runId = this.activeByTask.get(view.taskId)
    const run = runId ? this.runs.get(runId) : undefined
    if (run && !run.ended) {
      run.guidance.push(text)
      this.deps.store.append(view.taskId, { type: 'STEERED', instruction: text })
      log.info(`task #${view.ordinal} was steered by the voice assistant (applies from its next step)`)
      return { ok: true, text: `Task ${view.ordinal} will take that into account from its next step.` }
    }
    if (this.activeByTask.size >= (this.deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT)) {
      return { ok: false, error: 'Too many tasks are running to restart this one now. Cancel one first.' }
    }
    this.resume(view, text)
    return { ok: true, text: `Task ${view.ordinal} had stopped (${view.status}); it is running again with that instruction.` }
  }

  cancel(conversationKey: string, ref: unknown, reason?: string): { ok: true; text: string } | { ok: false; error: string } {
    const view = this.deps.store.resolve(conversationKey, ref)
    if (!view) return { ok: false, error: `No task ${String(ref)} in this conversation.` }
    const runId = this.activeByTask.get(view.taskId)
    const run = runId ? this.runs.get(runId) : undefined
    if (!run || run.ended) return { ok: false, error: `Task ${view.ordinal} is not running (it is ${view.status}).` }
    run.cancelReason = reason?.trim() || 'cancelled by the voice assistant'
    run.controller.abort()
    return { ok: true, text: `Stopping task ${view.ordinal}.` }
  }

  /** Stop every running task on shutdown — recorded as interrupted, not cancelled. */
  shutdown(): void {
    this.shuttingDown = true
    for (const run of this.runs.values()) {
      run.interruptedBy = 'Codexa was closed while this task was running'
      run.controller.abort()
    }
    for (const [qid, q] of [...this.pending]) {
      this.pending.delete(qid)
      q.cancel('Codexa is shutting down')
    }
    this.sandboxes.clear()
    if (this.watchdog) clearInterval(this.watchdog)
    this.watchdog = null
    this.unsub()
  }

  /** Lifecycle alias for {@link shutdown}. */
  dispose(): void {
    this.shutdown()
  }

  isRunning(taskId: string): boolean {
    return this.activeByTask.has(taskId)
  }

  // ── what the main assistant sees ─────────────────────────────────────────

  /**
   * The TASKS block for the main assistant's prompt. Marks every task's events up
   * to now as SEEN by the main (it has had the chance to mention them), which is
   * what keeps the narrator from repeating them.
   */
  worldModel(conversationKey: string, opts: { markSeen?: boolean } = {}): string {
    const tasks = this.deps.store.list(conversationKey, 20).filter((t) => !isStale(t))
    if (tasks.length === 0) return ''
    // "[new]" is judged BEFORE this read marks everything seen: it means news the
    // voice assistant has not been shown yet, so it is flagged exactly once.
    const lines = tasks.map((t) => taskLine(t, t.lastSeq > Math.max(t.seenSeq, t.toldSeq), this.liveness(t.taskId)))
    const inUse = this.deps.broker
      .snapshot()
      .filter((r) => r.holders.length > 0)
      .map((r) => `${r.label}: ${r.holders.map((h) => h.label).join(', ')}${r.waiting.length ? ` (waiting: ${r.waiting.map((w) => w.label).join(', ')})` : ''}`)
    if (opts.markSeen !== false) for (const t of tasks) this.deps.store.markSeen(t.taskId, t.lastSeq)
    return [
      'TASKS (background work in this conversation — live state, refreshed every turn; [new] = news you have not seen before):',
      ...lines,
      ...(inUse.length ? [`In use: ${inUse.join('; ')}.`] : [])
    ].join('\n')
  }

  /** check_tasks: a detailed look at one task, or the list. */
  describe(conversationKey: string, ref?: unknown): string {
    if (ref === undefined || ref === null || ref === '') {
      const block = this.worldModel(conversationKey)
      return block || 'No background tasks in this conversation.'
    }
    const view = this.deps.store.resolve(conversationKey, ref)
    if (!view) return `No task ${String(ref)} in this conversation.`
    this.deps.store.markSeen(view.taskId, view.lastSeq)
    const events = this.deps.store.events(view.taskId, Math.max(0, view.lastSeq - 400), 400)
    const recent = events
      .filter((e) => e.type !== 'ACTIVITY')
      .slice(-12)
      .map((e) => `  - ${eventLine(e)}`)
    const now = this.now()
    const steps = events
      .filter((e): e is Extract<LiveTaskEvent, { type: 'ACTIVITY' }> => e.type === 'ACTIVITY')
      .slice(-6)
      .map((e) => `${e.tool}${e.summary ? ` (${clip(e.summary, 60)})` : ''} ${formatDuration(now - e.at)} ago`)
    const out = [taskLine(view, false, this.liveness(view.taskId)), `Goal: ${view.goal}`]
    if (recent.length) out.push('Recent events:', ...recent)
    if (steps.length) out.push(`Recent steps (${view.activityCount} so far, newest last): ${steps.join('; ')}.`)
    if (view.report) out.push(`Report:\n${view.report}`)
    if (view.error) out.push(`Error: ${view.error}`)
    return out.join('\n')
  }

  // ── ILiveRunHooks (the Orchestrator's view of the live runtime) ───────────

  promptFor(run: LiveRunRef, ctx: { workspace: WorkspaceId; memKey: string; taskId: string }): LivePromptParts {
    if (run.role === 'main') {
      const catalog = (this.deps.tools.listFor(ctx.workspace) as Array<{ function?: { name?: string } }>).map(
        (d) => d.function?.name ?? ''
      )
      const direct = catalog.filter((n) => MAIN_DIRECT_TOOLS.has(n))
      const manifest = buildCapabilityManifest(catalog, direct)
      return { base: mainAssistantPrompt(manifest), volatile: this.worldModel(ctx.memKey) }
    }
    const view = run.liveTaskId ? this.deps.store.view(run.liveTaskId) : undefined
    const sandbox = view ? this.sandboxes.get(view.taskId) : undefined
    if (!view || !sandbox) return { base: '', volatile: '' }
    const catalog = (this.deps.tools.listFor(ctx.workspace) as Array<{ function?: { name?: string } }>).map(
      (d) => d.function?.name ?? ''
    )
    return {
      base: workerPrompt({
        ordinal: view.ordinal,
        title: view.title,
        grants: view.grants,
        sandbox,
        hasBrowser: catalog.includes('browser_engine_start'),
        hasComputer: catalog.includes('computer_use_start')
      }),
      volatile: ''
    }
  }

  allows(run: LiveRunRef, toolName: string): boolean {
    if (run.role === 'main') return mainMayUse(toolName)
    const view = run.liveTaskId ? this.deps.store.view(run.liveTaskId) : undefined
    return view ? workerMayUse(toolName, view.grants) : false
  }

  takeGuidance(run: LiveRunRef): string[] {
    if (run.role !== 'worker' || !run.liveTaskId) return []
    const runId = this.activeByTask.get(run.liveTaskId)
    const active = runId ? this.runs.get(runId) : undefined
    if (!active || active.guidance.length === 0) return []
    const out = active.guidance
    active.guidance = []
    return out.map((g) => `NEW INSTRUCTION FROM THE VOICE ASSISTANT (the owner's latest word — it overrides earlier details of your task): ${g}`)
  }

  holderLabel(run: LiveRunRef | undefined, taskId: string, workspace: WorkspaceId): string {
    if (run?.role === 'worker' && run.liveTaskId) {
      const v = this.deps.store.view(run.liveTaskId)
      if (v) return `task ${v.ordinal} (${v.title})`
    }
    if (run?.role === 'main') return 'the voice assistant'
    void taskId
    return `your ${workspace} chat`
  }

  /** A worker run is waiting for a resource another run holds. */
  noteResourceWait(run: LiveRunRef | undefined, resource: string, holder: string): void {
    if (run?.role !== 'worker' || !run.liveTaskId) return
    this.deps.store.append(run.liveTaskId, { type: 'RESOURCE_WAITING', resource: resourceLabel(resource), holder })
    log.info(`${this.label(run.liveTaskId)} is waiting for ${resourceLabel(resource)} (held by ${holder})`)
  }

  noteResourceAcquired(run: LiveRunRef | undefined, resource: string): void {
    if (run?.role !== 'worker' || !run.liveTaskId) return
    // The wait for the engine was not the worker being stuck: restart its clock.
    const active = this.activeRun(run.liveTaskId)
    if (active) this.signOfLife(active)
    const v = this.deps.store.view(run.liveTaskId)
    if (v?.waitingFor) {
      this.deps.store.append(run.liveTaskId, { type: 'RESOURCE_ACQUIRED', resource: resourceLabel(resource) })
      log.info(`${this.label(run.liveTaskId)} got ${resourceLabel(resource)}`)
    }
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

export function workerMemKey(view: Pick<LiveTaskView, 'workspace' | 'sessionId' | 'taskId'>): string {
  return `${view.workspace}#${view.sessionId ?? `live-${view.taskId}`}`
}

function briefFor(view: LiveTaskView, context?: string): string {
  const parts = [`TASK #${view.ordinal} — ${view.title}`, '', `GOAL: ${view.goal}`]
  if (context?.trim()) parts.push('', `CONTEXT FROM THE CONVERSATION: ${context.trim()}`)
  parts.push(
    '',
    'Work autonomously. Report facts with report_progress as you find them, use ask_parent only for what only the ' +
      'owner can tell you, and finish with your report.'
  )
  return parts.join('\n')
}

function synopsisFor(view: LiveTaskView): string {
  const parts = [`TASK #${view.ordinal} — ${view.title}`, `GOAL: ${view.goal}`, `This task was ${view.status} before; your earlier conversation is not available, so here is the record:`]
  for (const f of view.findings) parts.push(`• finding: ${f.summary}${f.evidence ? ` (evidence: ${f.evidence})` : ''}`)
  if (view.lastProgress) parts.push(`• last progress: ${view.lastProgress.summary}`)
  if (view.report) parts.push(`• your report: ${clip(view.report, 1500)}`)
  if (view.error) parts.push(`• it failed with: ${view.error}`)
  parts.push(`Your working folder still has whatever you wrote there: check it before redoing work.`)
  return parts.join('\n')
}

function deriveTitle(goal: string): string {
  const words = goal.replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ')
  return words.length > 48 ? `${words.slice(0, 47)}…` : words || 'task'
}

function unique(list: string[]): string[] {
  const out: string[] = []
  for (const p of list) {
    if (!p) continue
    const r = path.resolve(p)
    if (!out.includes(r)) out.push(r)
  }
  return out
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** The first non-empty line of a tool result, secret-redacted and clipped (for logs). */
function firstLine(s: string, max: number): string {
  const line = s.split('\n').find((l) => l.trim()) ?? ''
  return clip(redactSecretsInText(line.trim()), max)
}

/** The most recently started tool that is still running, if any. */
function newestTool(p: RunPulse): string | undefined {
  let last: string | undefined
  for (const name of p.tools.values()) last = name
  return last
}

function failureText(reason: string, lastError: string | undefined, partial: string): string {
  const why =
    reason === 'max_steps'
      ? 'it hit the step limit before finishing'
      : reason === 'rate_limited'
        ? 'the model provider rate-limited it'
        : reason === 'context_exhausted'
          ? 'it ran out of context'
          : lastError
            ? lastError
            : `it stopped (${reason})`
  return partial ? `${why}. Partial result: ${clip(partial, 1200)}` : why
}

/** Terminal tasks drop out of the TASKS block after an hour of no news. */
function isStale(t: LiveTaskView): boolean {
  return isTerminalStatus(t.status) && t.toldSeq >= t.lastSeq && Date.now() - t.updatedAt > 60 * 60_000
}

function statusWords(t: LiveTaskView): string {
  switch (t.status) {
    case 'running':
      return `running (${t.phase.replace('_', ' ')})`
    case 'waiting_input':
      return 'NEEDS INPUT'
    case 'waiting_resource':
      return `waiting for ${t.waitingFor?.resource ?? 'a shared engine'}${t.waitingFor ? ` (held by ${t.waitingFor.holder})` : ''}`
    case 'completed':
      return 'done'
    case 'failed':
      return 'failed'
    case 'cancelled':
      return 'cancelled'
    case 'interrupted':
      return 'interrupted'
  }
}

/**
 * One task's lines in the TASKS block. `now` is the live pulse of a running task
 * ({@link TaskSupervisor.liveness}) — without it "running" would say only that the
 * task has not ended, not that it is getting anywhere.
 */
function taskLine(t: LiveTaskView, fresh: boolean, now?: string): string {
  const bits: string[] = [`• #${t.ordinal} "${t.title}" — ${statusWords(t)}${fresh ? ' [new]' : ''}`]
  if (now) bits.push(`  now: ${now}`)
  if (t.pendingQuestion) {
    bits.push(`  question: "${t.pendingQuestion.question}"${t.pendingQuestion.options?.length ? ` (options: ${t.pendingQuestion.options.join(' / ')})` : ''}`)
  }
  const findings = t.findings.slice(-3)
  for (const f of findings) bits.push(`  found: ${f.summary} (confidence ${Math.round(f.confidence * 100)}%)`)
  const lastFinding = findings[findings.length - 1]
  if (t.lastProgress && (!lastFinding || t.lastProgress.seq > lastFinding.seq)) {
    bits.push(`  latest: ${t.lastProgress.summary}`)
  }
  if (t.blocked && t.status === 'running') bits.push(`  blocked: ${t.blocked.reason}`)
  if (t.report) bits.push(`  report: ${clip(t.report.replace(/\s+/g, ' '), 600)}`)
  if (t.error) bits.push(`  error: ${clip(t.error, 300)}`)
  return bits.join('\n')
}

function eventLine(e: LiveTaskEvent): string {
  switch (e.type) {
    case 'TASK_CREATED':
      return `created (grants: ${e.grants.join(', ') || 'default'})`
    case 'PHASE':
      return `phase → ${e.phase}${e.note ? `: ${e.note}` : ''}`
    case 'ACTIVITY':
      return `${e.tool}: ${e.summary}`
    case 'PROGRESS':
      return `progress: ${e.summary}${e.nextStep ? ` (next: ${e.nextStep})` : ''}`
    case 'FINDING':
      return `finding (${Math.round(e.confidence * 100)}%): ${e.summary}${e.evidence ? ` — evidence: ${e.evidence}` : ''}`
    case 'BLOCKED':
      return `blocked: ${e.reason}`
    case 'QUESTION':
      return `asked: ${e.question}`
    case 'ANSWERED':
      return `answered by ${e.by}: ${e.answer}`
    case 'RESOURCE_WAITING':
      return `waiting for ${e.resource} (held by ${e.holder})`
    case 'RESOURCE_ACQUIRED':
      return `got ${e.resource}`
    case 'STEERED':
      return `steered: ${e.instruction}`
    case 'RESUMED':
      return `resumed: ${e.instruction}`
    case 'STALLED':
      return `stalled: ${stallReason(e)}`
    case 'RECOVERED':
      return `moving again after ${formatDuration(e.stalledMs)} without progress`
    case 'COMPLETED':
      return 'completed'
    case 'FAILED':
      return `failed: ${e.error}`
    case 'CANCELLED':
      return `cancelled${e.reason ? `: ${e.reason}` : ''}`
    case 'INTERRUPTED':
      return `interrupted: ${e.reason}`
  }
}

/** A one-line, secret-free summary of a tool call's arguments for the activity log. */
export function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = input[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (Array.isArray(v) && v.length) return v.filter((x) => typeof x === 'string').join(', ')
    }
    return undefined
  }
  // Typed text and message bodies are deliberately NOT summarized — they can be a
  // password or a private message, and the activity log is shown and persisted.
  const value = pick('url', 'query', 'queries', 'path', 'paths', 'command', 'name', 'app', 'title') ?? ''
  const oneLine = redactSecretsInText(value).replace(/\s+/g, ' ')
  void name
  return oneLine.length > 140 ? `${oneLine.slice(0, 139)}…` : oneLine
}
