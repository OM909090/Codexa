import type { Statement } from 'better-sqlite3'
import { isWorkspaceId } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'
import { normalizeGrants, parseEventBody, serializeEventBody, type LiveTaskEvent, type LiveTaskStatus } from '../../live/events'
import type { LiveTaskPatch, LiveTaskPersistence, LiveTaskRow } from '../../live/TaskStore'
import { corruptRow } from './rowGuard'

const STATUSES: ReadonlySet<string> = new Set<LiveTaskStatus>([
  'running',
  'waiting_input',
  'waiting_resource',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
])

interface TaskRowRaw {
  task_id: string
  ordinal: number
  conversation_key: string
  workspace: string
  title: string
  goal: string
  status: string
  session_id: string | null
  parent_session_id: string | null
  grants: string | null
  root: string
  created_at: number
  updated_at: number
  seen_seq: number
  told_seq: number
}

interface EventRowRaw {
  seq: number
  task_id: string
  conversation_key: string
  at: number
  type: string
  payload: string
}

/**
 * Prepared-statement wrapper over the live runtime's two tables (schema v33):
 * `live_tasks` — one row per delegated background task, status denormalized from
 * its events — and `live_task_events`, the append-only event log every task view
 * is folded from (see TaskStore).
 */
export class LiveTaskRepository implements LiveTaskPersistence {
  private readonly insertTaskStmt: Statement
  private readonly getTaskStmt: Statement
  private readonly listAllStmt: Statement
  private readonly listByConversationStmt: Statement
  private readonly nonTerminalStmt: Statement
  private readonly maxOrdinalStmt: Statement
  private readonly appendEventStmt: Statement
  private readonly eventsStmt: Statement
  private readonly updateStmtCache = new Map<string, Statement>()

  constructor(private readonly db: DatabaseService) {
    this.insertTaskStmt = db.raw.prepare(
      `INSERT INTO live_tasks
         (task_id, ordinal, conversation_key, workspace, title, goal, status, session_id, parent_session_id,
          grants, root, created_at, updated_at, seen_seq, told_seq)
       VALUES (@taskId, @ordinal, @conversationKey, @workspace, @title, @goal, @status, @sessionId, @parentSessionId,
          @grants, @root, @createdAt, @updatedAt, @seenSeq, @toldSeq)`
    )
    this.getTaskStmt = db.raw.prepare('SELECT * FROM live_tasks WHERE task_id = ?')
    this.listAllStmt = db.raw.prepare('SELECT * FROM live_tasks ORDER BY created_at DESC, ordinal DESC LIMIT ?')
    this.listByConversationStmt = db.raw.prepare(
      'SELECT * FROM live_tasks WHERE conversation_key = ? ORDER BY created_at DESC, ordinal DESC LIMIT ?'
    )
    this.nonTerminalStmt = db.raw.prepare(
      "SELECT * FROM live_tasks WHERE status IN ('running', 'waiting_input', 'waiting_resource')"
    )
    this.maxOrdinalStmt = db.raw.prepare('SELECT MAX(ordinal) AS m FROM live_tasks WHERE conversation_key = ?')
    this.appendEventStmt = db.raw.prepare(
      `INSERT INTO live_task_events (task_id, conversation_key, at, type, payload)
       VALUES (@taskId, @conversationKey, @at, @type, @payload)`
    )
    this.eventsStmt = db.raw.prepare(
      'SELECT * FROM live_task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
    )
  }

  insertTask(row: LiveTaskRow): void {
    this.insertTaskStmt.run({
      taskId: row.taskId,
      ordinal: row.ordinal,
      conversationKey: row.conversationKey,
      workspace: row.workspace,
      title: row.title,
      goal: row.goal,
      status: row.status,
      sessionId: row.sessionId ?? null,
      parentSessionId: row.parentSessionId ?? null,
      grants: JSON.stringify(row.grants),
      root: row.root,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      seenSeq: row.seenSeq,
      toldSeq: row.toldSeq
    })
  }

  updateTask(taskId: string, patch: LiveTaskPatch): void {
    // Only the columns the patch names — each writer touches its own fields, so a
    // watermark update can never clobber a status written a moment earlier.
    const sets: string[] = []
    const params: Record<string, unknown> = { taskId }
    const col = (name: string, key: string, value: unknown): void => {
      sets.push(`${name} = @${key}`)
      params[key] = value
    }
    if (patch.status !== undefined) col('status', 'status', patch.status)
    if (patch.updatedAt !== undefined) col('updated_at', 'updatedAt', Math.floor(patch.updatedAt))
    if (patch.seenSeq !== undefined) col('seen_seq', 'seenSeq', Math.floor(patch.seenSeq))
    if (patch.toldSeq !== undefined) col('told_seq', 'toldSeq', Math.floor(patch.toldSeq))
    if (patch.sessionId !== undefined) col('session_id', 'sessionId', patch.sessionId)
    if (sets.length === 0) return
    const key = sets.join(', ')
    let stmt = this.updateStmtCache.get(key)
    if (!stmt) {
      stmt = this.db.raw.prepare(`UPDATE live_tasks SET ${key} WHERE task_id = @taskId`)
      this.updateStmtCache.set(key, stmt)
    }
    stmt.run(params)
  }

  getTask(taskId: string): LiveTaskRow | undefined {
    const raw = this.getTaskStmt.get(taskId) as TaskRowRaw | undefined
    return raw ? toRow(raw) ?? undefined : undefined
  }

  listTasks(conversationKey?: string, limit = 50): LiveTaskRow[] {
    const safe = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50
    const rows = (
      conversationKey ? this.listByConversationStmt.all(conversationKey, safe) : this.listAllStmt.all(safe)
    ) as TaskRowRaw[]
    return rows.map(toRow).filter((r): r is LiveTaskRow => r !== null)
  }

  nonTerminal(): LiveTaskRow[] {
    return (this.nonTerminalStmt.all() as TaskRowRaw[]).map(toRow).filter((r): r is LiveTaskRow => r !== null)
  }

  nextOrdinal(conversationKey: string): number {
    const row = this.maxOrdinalStmt.get(conversationKey) as { m: number | null } | undefined
    return (typeof row?.m === 'number' ? row.m : 0) + 1
  }

  appendEvent(e: Omit<LiveTaskEvent, 'seq'>): number {
    const { taskId, conversationKey, at, ...body } = e as Omit<LiveTaskEvent, 'seq'> & Record<string, unknown>
    const { type, payload } = serializeEventBody(body as never)
    const info = this.appendEventStmt.run({ taskId, conversationKey, at: Math.floor(at), type, payload })
    return Number(info.lastInsertRowid)
  }

  events(taskId: string, afterSeq = 0, limit = 200): LiveTaskEvent[] {
    const rows = this.eventsStmt.all(taskId, Math.floor(afterSeq), Math.max(1, Math.floor(limit))) as EventRowRaw[]
    const out: LiveTaskEvent[] = []
    for (const r of rows) {
      const body = parseEventBody(r.type, r.payload)
      if (!body) {
        corruptRow('live_task_events.payload', new Error(`seq ${r.seq}`), null)
        continue
      }
      out.push({ ...body, seq: r.seq, taskId: r.task_id, conversationKey: r.conversation_key, at: r.at } as LiveTaskEvent)
    }
    return out
  }
}

function toRow(r: TaskRowRaw): LiveTaskRow | null {
  if (!isWorkspaceId(r.workspace) || !STATUSES.has(r.status)) {
    return corruptRow('live_tasks', new Error(`task ${r.task_id}: workspace=${r.workspace} status=${r.status}`), null)
  }
  let grants: unknown = []
  try {
    grants = r.grants ? JSON.parse(r.grants) : []
  } catch (err) {
    grants = corruptRow('live_tasks.grants', err, [])
  }
  return {
    taskId: r.task_id,
    ordinal: r.ordinal,
    conversationKey: r.conversation_key,
    workspace: r.workspace,
    title: r.title,
    goal: r.goal,
    status: r.status as LiveTaskStatus,
    ...(r.session_id ? { sessionId: r.session_id } : {}),
    ...(r.parent_session_id ? { parentSessionId: r.parent_session_id } : {}),
    grants: normalizeGrants(grants),
    root: r.root,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    seenSeq: r.seen_seq ?? 0,
    toldSeq: r.told_seq ?? 0
  }
}
