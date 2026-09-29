import type { WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import {
  clamp01,
  isTerminalStatus,
  stallReason,
  type LiveEventBody,
  type LiveEventType,
  type LiveGrant,
  type LivePhase,
  type LiveTaskEvent,
  type LiveTaskStatus
} from './events'

const log = createLogger('live:store')

/** One task's durable record (the `live_tasks` row). */
export interface LiveTaskRow {
  taskId: string
  /** Per-conversation handle the owner and the main assistant use: "task 3". */
  ordinal: number
  conversationKey: string
  workspace: WorkspaceId
  title: string
  goal: string
  status: LiveTaskStatus
  /** The worker's own (child) session — its transcript and audit trail. */
  sessionId?: string
  /** The delegating conversation's session. */
  parentSessionId?: string
  grants: LiveGrant[]
  /** The sandbox working directory. */
  root: string
  createdAt: number
  updatedAt: number
  /** Highest event seq the main assistant has SEEN (e.g. in check_tasks or its world model). */
  seenSeq: number
  /** Highest event seq already TOLD to the owner (narrated or said by the main). */
  toldSeq: number
}

export type LiveTaskPatch = Partial<Pick<LiveTaskRow, 'status' | 'updatedAt' | 'seenSeq' | 'toldSeq' | 'sessionId'>>

/** Storage port — a SQLite repository in the app, an in-memory map in tests/no-DB. */
export interface LiveTaskPersistence {
  insertTask(row: LiveTaskRow): void
  updateTask(taskId: string, patch: LiveTaskPatch): void
  getTask(taskId: string): LiveTaskRow | undefined
  listTasks(conversationKey?: string, limit?: number): LiveTaskRow[]
  /** Tasks not in a terminal status (the boot-time recovery set). */
  nonTerminal(): LiveTaskRow[]
  nextOrdinal(conversationKey: string): number
  appendEvent(e: Omit<LiveTaskEvent, 'seq'>): number
  events(taskId: string, afterSeq?: number, limit?: number): LiveTaskEvent[]
}

/** A task's derived state: the row plus a fold over its events. */
export interface LiveTaskView extends LiveTaskRow {
  phase: LivePhase
  findings: Array<{ seq: number; summary: string; importance: number; confidence: number; evidence?: string; at: number }>
  lastProgress?: { seq: number; summary: string; at: number; nextStep?: string }
  pendingQuestion?: { seq: number; questionId: string; question: string; options?: string[]; why?: string; at: number }
  waitingFor?: { resource: string; holder: string; at: number }
  blocked?: { reason: string; at: number }
  /** The watchdog's latest STALLED report, until the worker shows a sign of life. */
  stalled?: { seq: number; reason: string; at: number }
  report?: string
  error?: string
  activityCount: number
  lastActivity?: { seq: number; tool: string; summary: string; at: number }
  lastSeq: number
}

/** Findings kept on a view (the newest win). Older ones stay in the event log. */
const MAX_VIEW_FINDINGS = 8

/**
 * Events that do NOT end a stall: they come from the main side (a steer, an
 * answer to a question) or are the stall itself, so they say nothing about
 * whether the worker is moving. Every other event is the worker (or its run
 * ending) doing something.
 */
const KEEPS_STALL: ReadonlySet<LiveEventType> = new Set<LiveEventType>(['TASK_CREATED', 'STEERED', 'ANSWERED', 'STALLED'])

/** Status after an event, or the prior status when the event does not move it. */
export function nextStatus(prev: LiveTaskStatus, e: LiveEventBody): LiveTaskStatus {
  switch (e.type) {
    case 'COMPLETED':
      return 'completed'
    case 'FAILED':
      return 'failed'
    case 'CANCELLED':
      return 'cancelled'
    case 'INTERRUPTED':
      return 'interrupted'
    case 'RESUMED':
      return 'running'
    default:
      break
  }
  // A late event from a finished task (a trailing activity row) never revives it.
  if (isTerminalStatus(prev)) return prev
  switch (e.type) {
    case 'QUESTION':
      return 'waiting_input'
    case 'ANSWERED':
      return prev === 'waiting_input' ? 'running' : prev
    case 'RESOURCE_WAITING':
      return 'waiting_resource'
    case 'RESOURCE_ACQUIRED':
      return prev === 'waiting_resource' ? 'running' : prev
    default:
      return prev
  }
}

/** Fold one event into a view (pure — returns a new object). */
export function reduceView(view: LiveTaskView, e: LiveTaskEvent): LiveTaskView {
  const v: LiveTaskView = { ...view, lastSeq: Math.max(view.lastSeq, e.seq), updatedAt: Math.max(view.updatedAt, e.at) }
  v.status = nextStatus(view.status, e)
  if (!KEEPS_STALL.has(e.type)) v.stalled = undefined
  switch (e.type) {
    case 'TASK_CREATED':
      v.phase = 'started'
      break
    case 'PHASE':
      v.phase = e.phase
      if (e.phase !== 'blocked') v.blocked = undefined
      break
    case 'ACTIVITY':
      v.activityCount = view.activityCount + 1
      v.lastActivity = { seq: e.seq, tool: e.tool, summary: e.summary, at: e.at }
      break
    case 'PROGRESS':
      v.lastProgress = { seq: e.seq, summary: e.summary, at: e.at, ...(e.nextStep ? { nextStep: e.nextStep } : {}) }
      if (e.phase) v.phase = e.phase
      break
    case 'FINDING':
      v.findings = [
        ...view.findings,
        {
          seq: e.seq,
          summary: e.summary,
          importance: clamp01(e.importance, 0.6),
          confidence: clamp01(e.confidence, 0.5),
          ...(e.evidence ? { evidence: e.evidence } : {}),
          at: e.at
        }
      ].slice(-MAX_VIEW_FINDINGS)
      if (v.phase === 'started' || v.phase === 'exploring' || v.phase === 'investigating') v.phase = 'found_lead'
      break
    case 'BLOCKED':
      v.blocked = { reason: e.reason, at: e.at }
      v.phase = 'blocked'
      break
    case 'QUESTION':
      v.pendingQuestion = {
        seq: e.seq,
        questionId: e.questionId,
        question: e.question,
        ...(e.options?.length ? { options: e.options } : {}),
        ...(e.why ? { why: e.why } : {}),
        at: e.at
      }
      break
    case 'ANSWERED':
      if (view.pendingQuestion?.questionId === e.questionId) v.pendingQuestion = undefined
      break
    case 'RESOURCE_WAITING':
      v.waitingFor = { resource: e.resource, holder: e.holder, at: e.at }
      break
    case 'RESOURCE_ACQUIRED':
      if (view.waitingFor?.resource === e.resource) v.waitingFor = undefined
      break
    case 'STEERED':
      break
    case 'STALLED':
      v.stalled = { seq: e.seq, reason: stallReason(e), at: e.at }
      break
    case 'RECOVERED':
      break
    case 'RESUMED':
      v.report = undefined
      v.error = undefined
      v.blocked = undefined
      v.pendingQuestion = undefined
      v.waitingFor = undefined
      if (v.phase === 'completed' || v.phase === 'blocked') v.phase = 'exploring'
      break
    case 'COMPLETED':
      v.report = e.report
      v.phase = 'completed'
      v.pendingQuestion = undefined
      v.waitingFor = undefined
      break
    case 'FAILED':
      v.error = e.error
      v.pendingQuestion = undefined
      v.waitingFor = undefined
      break
    case 'CANCELLED':
    case 'INTERRUPTED':
      v.pendingQuestion = undefined
      v.waitingFor = undefined
      break
  }
  return v
}

function emptyView(row: LiveTaskRow): LiveTaskView {
  return { ...row, phase: 'started', findings: [], activityCount: 0, lastSeq: 0 }
}

/** Events a view is rebuilt from on a cold read (the reducer only needs the recent tail
 *  for the view's bounded fields, but the status/phase need the whole arc). */
const REBUILD_EVENT_LIMIT = 5_000

/**
 * The event-sourced task store.
 *
 * Every state change of every task is an appended {@link LiveTaskEvent}; the
 * task's status column is a denormalized cache of the reducer's answer, kept so
 * listing tasks never replays logs. Views are folded incrementally in memory and
 * rebuilt from the log on first access after a restart.
 */
export class TaskStore {
  private readonly persistence: LiveTaskPersistence
  private readonly views = new Map<string, LiveTaskView>()
  private readonly listeners = new Set<(e: LiveTaskEvent, view: LiveTaskView) => void>()

  constructor(persistence: LiveTaskPersistence | null) {
    this.persistence = persistence ?? new InMemoryLiveTaskPersistence()
  }

  nextOrdinal(conversationKey: string): number {
    return this.persistence.nextOrdinal(conversationKey)
  }

  /** Create a task and record its TASK_CREATED event. */
  create(row: Omit<LiveTaskRow, 'status' | 'updatedAt' | 'seenSeq' | 'toldSeq'>): LiveTaskView {
    const full: LiveTaskRow = { ...row, status: 'running', updatedAt: row.createdAt, seenSeq: 0, toldSeq: 0 }
    this.persistence.insertTask(full)
    this.views.set(full.taskId, emptyView(full))
    this.append(full.taskId, { type: 'TASK_CREATED', goal: full.goal, title: full.title, grants: full.grants })
    return this.view(full.taskId)!
  }

  /** Append an event, fold it into the view, persist the status, notify listeners. */
  append(taskId: string, body: LiveEventBody, at: number = Date.now()): LiveTaskEvent | null {
    const view = this.view(taskId)
    if (!view) {
      log.warn('event for an unknown task dropped', { taskId, type: body.type })
      return null
    }
    const draft = { ...body, taskId, conversationKey: view.conversationKey, at } as Omit<LiveTaskEvent, 'seq'>
    const seq = this.persistence.appendEvent(draft)
    const event = { ...draft, seq } as LiveTaskEvent
    const next = reduceView(view, event)
    this.views.set(taskId, next)
    if (next.status !== view.status || next.updatedAt !== view.updatedAt) {
      this.persistence.updateTask(taskId, { status: next.status, updatedAt: next.updatedAt })
    }
    for (const fn of this.listeners) {
      try {
        fn(event, next)
      } catch (err) {
        log.warn('live event listener threw', err)
      }
    }
    return event
  }

  /** The task's current view (rebuilt from the log on first access). */
  view(taskId: string): LiveTaskView | undefined {
    const cached = this.views.get(taskId)
    if (cached) return cached
    const row = this.persistence.getTask(taskId)
    if (!row) return undefined
    let v = emptyView(row)
    for (const e of this.persistence.events(taskId, 0, REBUILD_EVENT_LIMIT)) v = reduceView(v, e)
    // The row's status is authoritative for anything the log cannot express (it
    // is written in the same step as each status-moving event).
    v.status = row.status
    v.seenSeq = row.seenSeq
    v.toldSeq = row.toldSeq
    this.views.set(taskId, v)
    return v
  }

  /** Resolve "3", "#3", "task 3" or a task id within a conversation. */
  resolve(conversationKey: string, ref: unknown): LiveTaskView | undefined {
    const raw = typeof ref === 'number' ? String(ref) : typeof ref === 'string' ? ref.trim() : ''
    if (!raw) return undefined
    const ordinalMatch = /^(?:task\s*)?#?\s*(\d{1,6})$/i.exec(raw)
    const tasks = this.list(conversationKey)
    if (ordinalMatch) {
      const n = Number(ordinalMatch[1])
      return tasks.find((t) => t.ordinal === n)
    }
    return tasks.find((t) => t.taskId === raw) ?? tasks.find((t) => t.taskId.startsWith(raw))
  }

  /** Views for one conversation (newest first), or every task when omitted. */
  list(conversationKey?: string, limit = 50): LiveTaskView[] {
    const rows = this.persistence.listTasks(conversationKey, limit)
    const out: LiveTaskView[] = []
    for (const r of rows) {
      const v = this.view(r.taskId)
      if (v) out.push(v)
    }
    return out
  }

  events(taskId: string, afterSeq = 0, limit = 200): LiveTaskEvent[] {
    return this.persistence.events(taskId, afterSeq, limit)
  }

  /** Record that the main assistant has seen a task's events up to `seq`. */
  markSeen(taskId: string, seq: number): void {
    const v = this.view(taskId)
    if (!v || seq <= v.seenSeq) return
    this.views.set(taskId, { ...v, seenSeq: seq })
    this.persistence.updateTask(taskId, { seenSeq: seq })
  }

  /** Record that a task's events up to `seq` were told to the owner. Telling implies seeing. */
  markTold(taskId: string, seq: number): void {
    const v = this.view(taskId)
    if (!v || seq <= v.toldSeq) return
    const seen = Math.max(v.seenSeq, seq)
    this.views.set(taskId, { ...v, toldSeq: seq, seenSeq: seen })
    this.persistence.updateTask(taskId, { toldSeq: seq, seenSeq: seen })
  }

  setSession(taskId: string, sessionId: string): void {
    const v = this.view(taskId)
    if (!v) return
    this.views.set(taskId, { ...v, sessionId })
    this.persistence.updateTask(taskId, { sessionId })
  }

  onEvent(fn: (e: LiveTaskEvent, view: LiveTaskView) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  /**
   * Boot-time recovery: a task that was running when the process died did not
   * finish — it was INTERRUPTED. Recorded as such (never silently "completed"),
   * so the main assistant can tell the owner and offer to resume it.
   */
  recoverInterrupted(reason = 'Codexa restarted while this task was running'): LiveTaskView[] {
    const out: LiveTaskView[] = []
    for (const row of this.persistence.nonTerminal()) {
      this.append(row.taskId, { type: 'INTERRUPTED', reason })
      const v = this.view(row.taskId)
      if (v) out.push(v)
    }
    return out
  }
}

/** Process-local persistence for tests and a database-less boot. */
export class InMemoryLiveTaskPersistence implements LiveTaskPersistence {
  private readonly tasks = new Map<string, LiveTaskRow>()
  private readonly log: LiveTaskEvent[] = []
  private seq = 0

  insertTask(row: LiveTaskRow): void {
    this.tasks.set(row.taskId, { ...row, grants: [...row.grants] })
  }

  updateTask(taskId: string, patch: LiveTaskPatch): void {
    const row = this.tasks.get(taskId)
    if (row) this.tasks.set(taskId, { ...row, ...patch })
  }

  getTask(taskId: string): LiveTaskRow | undefined {
    const row = this.tasks.get(taskId)
    return row ? { ...row } : undefined
  }

  listTasks(conversationKey?: string, limit = 50): LiveTaskRow[] {
    return [...this.tasks.values()]
      .filter((t) => !conversationKey || t.conversationKey === conversationKey)
      .sort((a, b) => b.createdAt - a.createdAt || b.ordinal - a.ordinal)
      .slice(0, limit)
      .map((t) => ({ ...t }))
  }

  nonTerminal(): LiveTaskRow[] {
    return [...this.tasks.values()].filter((t) => !isTerminalStatus(t.status)).map((t) => ({ ...t }))
  }

  nextOrdinal(conversationKey: string): number {
    let max = 0
    for (const t of this.tasks.values()) if (t.conversationKey === conversationKey) max = Math.max(max, t.ordinal)
    return max + 1
  }

  appendEvent(e: Omit<LiveTaskEvent, 'seq'>): number {
    this.seq += 1
    this.log.push({ ...e, seq: this.seq } as LiveTaskEvent)
    return this.seq
  }

  events(taskId: string, afterSeq = 0, limit = 200): LiveTaskEvent[] {
    return this.log.filter((e) => e.taskId === taskId && e.seq > afterSeq).slice(0, limit)
  }
}
