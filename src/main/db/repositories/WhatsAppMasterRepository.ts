import type { Database } from 'better-sqlite3'
import type {
  WaInstruction,
  WaMasterEvent,
  WaMasterEventKind,
  WaRelay,
  WaRelaySend,
  WaRelayStatus,
  WaTaskStatus,
  WaWorker,
  WaWorkerDecision,
  WaWorkerKind,
  WaWorkerStatus,
  WaWorkerTask
} from '@shared/waMaster'
import type { DatabaseService } from '../../core/DatabaseService'
import { swallow } from '@shared/swallow'

/**
 * Persistence for the WhatsApp master–worker system (schema v41). Every write
 * is a single statement or one transaction on the shared better-sqlite3
 * connection, so it is atomic with respect to the (single-threaded) main
 * process: two "first messages" from the same contact cannot both create a
 * worker — `INSERT OR IGNORE` on the UNIQUE jid lets exactly one win.
 */

interface WorkerRow {
  id: string
  jid: string
  kind: string
  display_name: string
  status: string
  status_detail: string
  paused: number
  created_at: number
  updated_at: number
  last_active_at: number | null
  last_inbound_at: number | null
  last_inbound_text: string | null
  last_outbound_at: number | null
  last_response: string | null
  last_decision: string | null
  history_messages: number
  hydrated_at: number | null
  turns: number
  error_count: number
  consecutive_errors: number
  last_error: string | null
  last_error_at: number | null
  current_task_id: string | null
  global_version_seen: number
  pending_tasks?: number
}

interface InstructionRow {
  id: string
  scope_key: string
  version: number
  action: string
  target_id: string | null
  text: string
  author: string
  origin: string
  created_at: number
}

interface TaskRow {
  id: string
  worker_jid: string
  relay_id: string | null
  kind: string
  instruction: string
  status: string
  priority: string
  origin: string
  approval_reason: string | null
  created_at: number
  updated_at: number
  started_at: number | null
  finished_at: number | null
  result: string | null
  error: string | null
  agent_task_id: string | null
}

interface RelayRow {
  id: string
  idempotency_key: string
  from_workspace: string
  from_session: string | null
  from_task_id: string | null
  requested_by: string
  recipient_jid: string | null
  recipient_name: string | null
  task_type: string
  instruction: string
  context: string
  files_json: string
  priority: string
  requires_approval: number
  approval_reason: string | null
  status: string
  worker_id: string | null
  route: string | null
  agent_task_id: string | null
  comm_id: string | null
  target_session: string | null
  created_at: number
  updated_at: number
  result: string | null
  error: string | null
  sends_json: string
}

interface EventRow {
  id: number
  at: number
  kind: string
  worker_jid: string | null
  relay_id: string | null
  task_id: string | null
  detail: string
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    // A corrupt JSON column degrades to the fallback rather than failing the read.
    swallow(err, 'wa_master.json_parse_failed')
    return fallback
  }
}

function toWorker(r: WorkerRow): WaWorker {
  return {
    id: r.id,
    jid: r.jid,
    kind: (r.kind === 'group' ? 'group' : 'dm'),
    displayName: r.display_name,
    status: r.status as WaWorkerStatus,
    statusDetail: r.status_detail ?? '',
    paused: r.paused === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.last_active_at ? { lastActiveAt: r.last_active_at } : {}),
    ...(r.last_inbound_at ? { lastInboundAt: r.last_inbound_at } : {}),
    ...(r.last_inbound_text ? { lastInboundText: r.last_inbound_text } : {}),
    ...(r.last_outbound_at ? { lastOutboundAt: r.last_outbound_at } : {}),
    ...(r.last_response ? { lastResponse: r.last_response } : {}),
    ...(r.last_decision ? { lastDecision: r.last_decision as WaWorkerDecision } : {}),
    historyMessages: r.history_messages ?? 0,
    ...(r.hydrated_at ? { hydratedAt: r.hydrated_at } : {}),
    turns: r.turns ?? 0,
    errorCount: r.error_count ?? 0,
    consecutiveErrors: r.consecutive_errors ?? 0,
    ...(r.last_error ? { lastError: r.last_error } : {}),
    ...(r.last_error_at ? { lastErrorAt: r.last_error_at } : {}),
    ...(r.current_task_id ? { currentTaskId: r.current_task_id } : {}),
    globalVersionSeen: r.global_version_seen ?? 0,
    ...(typeof r.pending_tasks === 'number' ? { pendingTasks: r.pending_tasks } : {})
  }
}

function scopeOf(key: string): { scope: 'global' | 'worker'; workerJid?: string } {
  if (key.startsWith('worker:')) return { scope: 'worker', workerJid: key.slice('worker:'.length) }
  return { scope: 'global' }
}

function toInstruction(r: InstructionRow): WaInstruction {
  return {
    id: r.id,
    ...scopeOf(r.scope_key),
    version: r.version,
    action: r.action === 'revoke' ? 'revoke' : 'add',
    ...(r.target_id ? { targetId: r.target_id } : {}),
    text: r.text,
    author: r.author === 'master' ? 'master' : 'owner',
    origin: r.origin,
    createdAt: r.created_at
  }
}

function toTask(r: TaskRow): WaWorkerTask {
  return {
    id: r.id,
    workerJid: r.worker_jid,
    ...(r.relay_id ? { relayId: r.relay_id } : {}),
    kind: r.kind as WaWorkerTask['kind'],
    instruction: r.instruction,
    status: r.status as WaTaskStatus,
    priority: (r.priority === 'high' || r.priority === 'low' ? r.priority : 'normal'),
    origin: r.origin,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.started_at ? { startedAt: r.started_at } : {}),
    ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
    ...(r.result ? { result: r.result } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.agent_task_id ? { agentTaskId: r.agent_task_id } : {}),
    ...(r.approval_reason ? { approvalReason: r.approval_reason } : {})
  }
}

function toRelay(r: RelayRow): WaRelay {
  return {
    id: r.id,
    idempotencyKey: r.idempotency_key,
    fromWorkspace: r.from_workspace,
    ...(r.from_session ? { fromSession: r.from_session } : {}),
    ...(r.from_task_id ? { fromTaskId: r.from_task_id } : {}),
    requestedBy: r.requested_by,
    ...(r.recipient_jid ? { recipientJid: r.recipient_jid } : {}),
    ...(r.recipient_name ? { recipientName: r.recipient_name } : {}),
    taskType: r.task_type as WaRelay['taskType'],
    instruction: r.instruction,
    context: r.context ?? '',
    files: parseJson<WaRelay['files']>(r.files_json, []),
    priority: (r.priority === 'high' || r.priority === 'low' ? r.priority : 'normal'),
    requiresApproval: r.requires_approval === 1,
    ...(r.approval_reason ? { approvalReason: r.approval_reason } : {}),
    status: r.status as WaRelayStatus,
    ...(r.worker_id ? { workerId: r.worker_id } : {}),
    ...(r.route === 'worker' || r.route === 'master' ? { route: r.route } : {}),
    ...(r.agent_task_id ? { agentTaskId: r.agent_task_id } : {}),
    ...(r.comm_id ? { commId: r.comm_id } : {}),
    ...(r.target_session ? { targetSessionId: r.target_session } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...(r.result ? { result: r.result } : {}),
    ...(r.error ? { error: r.error } : {}),
    sends: parseJson<WaRelaySend[]>(r.sends_json, [])
  }
}

function toEvent(r: EventRow): WaMasterEvent {
  return {
    id: r.id,
    at: r.at,
    kind: r.kind as WaMasterEventKind,
    ...(r.worker_jid ? { workerJid: r.worker_jid } : {}),
    ...(r.relay_id ? { relayId: r.relay_id } : {}),
    ...(r.task_id ? { taskId: r.task_id } : {}),
    detail: r.detail
  }
}

/** Columns a worker patch may set (the rest are owned by dedicated methods). */
export interface WorkerPatch {
  displayName?: string
  status?: WaWorkerStatus
  statusDetail?: string
  paused?: boolean
  lastActiveAt?: number
  lastInboundAt?: number
  lastInboundText?: string | null
  lastOutboundAt?: number
  lastResponse?: string | null
  lastDecision?: WaWorkerDecision
  historyMessages?: number
  hydratedAt?: number
  lastError?: string | null
  lastErrorAt?: number
  currentTaskId?: string | null
  globalVersionSeen?: number
}

const WORKER_COLUMNS: Record<keyof WorkerPatch, string> = {
  displayName: 'display_name',
  status: 'status',
  statusDetail: 'status_detail',
  paused: 'paused',
  lastActiveAt: 'last_active_at',
  lastInboundAt: 'last_inbound_at',
  lastInboundText: 'last_inbound_text',
  lastOutboundAt: 'last_outbound_at',
  lastResponse: 'last_response',
  lastDecision: 'last_decision',
  historyMessages: 'history_messages',
  hydratedAt: 'hydrated_at',
  lastError: 'last_error',
  lastErrorAt: 'last_error_at',
  currentTaskId: 'current_task_id',
  globalVersionSeen: 'global_version_seen'
}

export interface TaskPatch {
  status?: WaTaskStatus
  startedAt?: number
  finishedAt?: number
  result?: string | null
  error?: string | null
  agentTaskId?: string | null
  approvalReason?: string | null
  instruction?: string
}

const TASK_COLUMNS: Record<keyof TaskPatch, string> = {
  status: 'status',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  result: 'result',
  error: 'error',
  agentTaskId: 'agent_task_id',
  approvalReason: 'approval_reason',
  instruction: 'instruction'
}

export interface RelayPatch {
  status?: WaRelayStatus
  recipientJid?: string | null
  recipientName?: string | null
  workerId?: string | null
  route?: 'worker' | 'master' | null
  agentTaskId?: string | null
  commId?: string | null
  targetSessionId?: string | null
  result?: string | null
  error?: string | null
  requiresApproval?: boolean
  approvalReason?: string | null
  sends?: WaRelaySend[]
}

const RELAY_COLUMNS: Record<keyof RelayPatch, string> = {
  status: 'status',
  recipientJid: 'recipient_jid',
  recipientName: 'recipient_name',
  workerId: 'worker_id',
  route: 'route',
  agentTaskId: 'agent_task_id',
  commId: 'comm_id',
  targetSessionId: 'target_session',
  result: 'result',
  error: 'error',
  requiresApproval: 'requires_approval',
  approvalReason: 'approval_reason',
  sends: 'sends_json'
}

function sqlValue(key: string, v: unknown): unknown {
  if (v === undefined) return undefined
  if (key === 'paused' || key === 'requiresApproval') return v ? 1 : 0
  if (key === 'sends') return JSON.stringify(v ?? [])
  return v
}

const EVENT_RETENTION = 5_000

export class WhatsAppMasterRepository {
  private readonly db: Database
  private eventInserts = 0

  constructor(db: DatabaseService | { raw: Database }) {
    this.db = db.raw
  }

  // ── workers ────────────────────────────────────────────────────────────────
  /** Create the worker for `jid` unless it exists. Returns the row and whether
   *  THIS call created it (exactly one caller ever sees `created: true`). */
  ensureWorker(input: { id: string; jid: string; kind: WaWorkerKind; displayName: string; now: number }): {
    worker: WaWorker
    created: boolean
  } {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO wa_workers (id, jid, kind, display_name, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'initializing', ?, ?)`
      )
      .run(input.id, input.jid, input.kind, input.displayName, input.now, input.now)
    const row = this.db.prepare(`SELECT * FROM wa_workers WHERE jid = ?`).get(input.jid) as WorkerRow
    return { worker: toWorker(row), created: info.changes === 1 }
  }

  getWorker(jid: string): WaWorker | null {
    const row = this.db.prepare(`SELECT * FROM wa_workers WHERE jid = ?`).get(jid) as WorkerRow | undefined
    return row ? toWorker(row) : null
  }

  getWorkerById(id: string): WaWorker | null {
    const row = this.db.prepare(`SELECT * FROM wa_workers WHERE id = ?`).get(id) as WorkerRow | undefined
    return row ? toWorker(row) : null
  }

  listWorkers(): WaWorker[] {
    const rows = this.db
      .prepare(
        `SELECT w.*, (SELECT COUNT(*) FROM wa_worker_tasks t WHERE t.worker_jid = w.jid
                        AND t.status IN ('pending','running','awaiting_approval')) AS pending_tasks
           FROM wa_workers w
          ORDER BY COALESCE(w.last_active_at, w.updated_at) DESC`
      )
      .all() as WorkerRow[]
    return rows.map(toWorker)
  }

  patchWorker(jid: string, patch: WorkerPatch, now: number): WaWorker | null {
    const sets: string[] = []
    const params: Record<string, unknown> = { jid }
    for (const [k, col] of Object.entries(WORKER_COLUMNS) as Array<[keyof WorkerPatch, string]>) {
      if (!(k in patch)) continue
      const v = sqlValue(k, patch[k])
      if (v === undefined) continue
      sets.push(`${col} = @${col}`)
      params[col] = v
    }
    if (sets.length === 0) return this.getWorker(jid)
    sets.push('updated_at = @updated_at')
    params.updated_at = now
    this.db.prepare(`UPDATE wa_workers SET ${sets.join(', ')} WHERE jid = @jid`).run(params)
    return this.getWorker(jid)
  }

  /** Count a finished turn atomically (turns++, error streak reset or bumped). */
  countTurn(jid: string, ok: boolean, now: number, error?: string): void {
    if (ok) {
      this.db
        .prepare(`UPDATE wa_workers SET turns = turns + 1, consecutive_errors = 0, updated_at = ? WHERE jid = ?`)
        .run(now, jid)
    } else {
      this.db
        .prepare(
          `UPDATE wa_workers SET error_count = error_count + 1, consecutive_errors = consecutive_errors + 1,
                  last_error = ?, last_error_at = ?, updated_at = ? WHERE jid = ?`
        )
        .run(error ?? 'error', now, now, jid)
    }
  }

  // ── instructions ──────────────────────────────────────────────────────────
  /** Append one change to a scope's log with the next version, atomically. */
  appendInstruction(input: {
    id: string
    scopeKey: string
    action: 'add' | 'revoke'
    targetId?: string
    text: string
    author: 'owner' | 'master'
    origin: string
    now: number
  }): WaInstruction {
    const txn = this.db.transaction(() => {
      const row = this.db
        .prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM wa_instructions WHERE scope_key = ?`)
        .get(input.scopeKey) as { v: number }
      const version = (row?.v ?? 0) + 1
      this.db
        .prepare(
          `INSERT INTO wa_instructions (id, scope_key, version, action, target_id, text, author, origin, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(input.id, input.scopeKey, version, input.action, input.targetId ?? null, input.text, input.author, input.origin, input.now)
      return version
    })
    txn()
    return this.getInstruction(input.id) as WaInstruction
  }

  getInstruction(id: string): WaInstruction | null {
    const row = this.db.prepare(`SELECT * FROM wa_instructions WHERE id = ?`).get(id) as InstructionRow | undefined
    return row ? toInstruction(row) : null
  }

  /** Full change log of one scope, oldest first. */
  listInstructions(scopeKey: string): WaInstruction[] {
    const rows = this.db
      .prepare(`SELECT * FROM wa_instructions WHERE scope_key = ? ORDER BY version ASC`)
      .all(scopeKey) as InstructionRow[]
    return rows.map(toInstruction)
  }

  scopeVersion(scopeKey: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM wa_instructions WHERE scope_key = ?`)
      .get(scopeKey) as { v: number }
    return row?.v ?? 0
  }

  // ── tasks ─────────────────────────────────────────────────────────────────
  insertTask(t: WaWorkerTask): WaWorkerTask {
    this.db
      .prepare(
        `INSERT INTO wa_worker_tasks (id, worker_jid, relay_id, kind, instruction, status, priority, origin,
                                      approval_reason, created_at, updated_at, result)
         VALUES (@id, @worker_jid, @relay_id, @kind, @instruction, @status, @priority, @origin,
                 @approval_reason, @created_at, @updated_at, @result)`
      )
      .run({
        id: t.id,
        worker_jid: t.workerJid,
        relay_id: t.relayId ?? null,
        kind: t.kind,
        instruction: t.instruction,
        status: t.status,
        priority: t.priority,
        origin: t.origin,
        approval_reason: t.approvalReason ?? null,
        created_at: t.createdAt,
        updated_at: t.updatedAt,
        result: t.result ?? null
      })
    return this.getTask(t.id) as WaWorkerTask
  }

  getTask(id: string): WaWorkerTask | null {
    const row = this.db.prepare(`SELECT * FROM wa_worker_tasks WHERE id = ?`).get(id) as TaskRow | undefined
    return row ? toTask(row) : null
  }

  patchTask(id: string, patch: TaskPatch, now: number): WaWorkerTask | null {
    const sets: string[] = []
    const params: Record<string, unknown> = { id }
    for (const [k, col] of Object.entries(TASK_COLUMNS) as Array<[keyof TaskPatch, string]>) {
      if (!(k in patch)) continue
      const v = patch[k]
      if (v === undefined) continue
      sets.push(`${col} = @${col}`)
      params[col] = v
    }
    if (sets.length === 0) return this.getTask(id)
    sets.push('updated_at = @updated_at')
    params.updated_at = now
    this.db.prepare(`UPDATE wa_worker_tasks SET ${sets.join(', ')} WHERE id = @id`).run(params)
    return this.getTask(id)
  }

  listTasks(filter: { workerJid?: string; statuses?: WaTaskStatus[]; limit?: number } = {}): WaWorkerTask[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.workerJid) {
      where.push('worker_jid = ?')
      params.push(filter.workerJid)
    }
    if (filter.statuses && filter.statuses.length > 0) {
      where.push(`status IN (${filter.statuses.map(() => '?').join(',')})`)
      params.push(...filter.statuses)
    }
    params.push(Math.max(1, Math.min(filter.limit ?? 100, 1000)))
    const rows = this.db
      .prepare(
        `SELECT * FROM wa_worker_tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY created_at DESC LIMIT ?`
      )
      .all(...params) as TaskRow[]
    return rows.map(toTask)
  }

  // ── relays ────────────────────────────────────────────────────────────────
  /** Insert unless the idempotency key exists. Returns the stored relay and
   *  whether this call created it. */
  insertRelay(r: WaRelay): { relay: WaRelay; created: boolean } {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO wa_relays (id, idempotency_key, from_workspace, from_session, from_task_id, requested_by,
                                          recipient_jid, recipient_name, task_type, instruction, context, files_json,
                                          priority, requires_approval, approval_reason, status, created_at, updated_at,
                                          sends_json, target_session)
         VALUES (@id, @key, @from_workspace, @from_session, @from_task_id, @requested_by, @recipient_jid, @recipient_name,
                 @task_type, @instruction, @context, @files_json, @priority, @requires_approval, @approval_reason,
                 @status, @created_at, @updated_at, '[]', @target_session)`
      )
      .run({
        id: r.id,
        key: r.idempotencyKey,
        from_workspace: r.fromWorkspace,
        from_session: r.fromSession ?? null,
        from_task_id: r.fromTaskId ?? null,
        requested_by: r.requestedBy,
        recipient_jid: r.recipientJid ?? null,
        recipient_name: r.recipientName ?? null,
        task_type: r.taskType,
        instruction: r.instruction,
        context: r.context,
        files_json: JSON.stringify(r.files ?? []),
        priority: r.priority,
        requires_approval: r.requiresApproval ? 1 : 0,
        approval_reason: r.approvalReason ?? null,
        status: r.status,
        created_at: r.createdAt,
        updated_at: r.updatedAt,
        target_session: r.targetSessionId ?? null
      })
    const row = this.db.prepare(`SELECT * FROM wa_relays WHERE idempotency_key = ?`).get(r.idempotencyKey) as RelayRow
    return { relay: toRelay(row), created: info.changes === 1 }
  }

  getRelay(id: string): WaRelay | null {
    const row = this.db.prepare(`SELECT * FROM wa_relays WHERE id = ?`).get(id) as RelayRow | undefined
    return row ? toRelay(row) : null
  }

  relayByAgentTask(agentTaskId: string): WaRelay | null {
    const row = this.db
      .prepare(`SELECT * FROM wa_relays WHERE agent_task_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(agentTaskId) as RelayRow | undefined
    return row ? toRelay(row) : null
  }

  patchRelay(id: string, patch: RelayPatch, now: number): WaRelay | null {
    const sets: string[] = []
    const params: Record<string, unknown> = { id }
    for (const [k, col] of Object.entries(RELAY_COLUMNS) as Array<[keyof RelayPatch, string]>) {
      if (!(k in patch)) continue
      const v = sqlValue(k, patch[k])
      if (v === undefined) continue
      sets.push(`${col} = @${col}`)
      params[col] = v
    }
    if (sets.length === 0) return this.getRelay(id)
    sets.push('updated_at = @updated_at')
    params.updated_at = now
    this.db.prepare(`UPDATE wa_relays SET ${sets.join(', ')} WHERE id = @id`).run(params)
    return this.getRelay(id)
  }

  listRelays(limit = 50, statuses?: WaRelayStatus[]): WaRelay[] {
    const where = statuses && statuses.length ? `WHERE status IN (${statuses.map(() => '?').join(',')})` : ''
    const rows = this.db
      .prepare(`SELECT * FROM wa_relays ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...(statuses ?? []), Math.max(1, Math.min(limit, 500))) as RelayRow[]
    return rows.map(toRelay)
  }

  // ── events ────────────────────────────────────────────────────────────────
  insertEvent(e: Omit<WaMasterEvent, 'id'>): WaMasterEvent {
    const info = this.db
      .prepare(`INSERT INTO wa_master_events (at, kind, worker_jid, relay_id, task_id, detail) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(e.at, e.kind, e.workerJid ?? null, e.relayId ?? null, e.taskId ?? null, e.detail)
    // Bounded retention: trim to the newest EVENT_RETENTION rows every 200 inserts.
    if (++this.eventInserts % 200 === 0) {
      this.db
        .prepare(`DELETE FROM wa_master_events WHERE id <= (SELECT MAX(id) FROM wa_master_events) - ?`)
        .run(EVENT_RETENTION)
    }
    return { id: Number(info.lastInsertRowid), ...e }
  }

  listEvents(filter: { workerJid?: string; relayId?: string; limit?: number } = {}): WaMasterEvent[] {
    const where: string[] = []
    const params: unknown[] = []
    if (filter.workerJid) {
      where.push('worker_jid = ?')
      params.push(filter.workerJid)
    }
    if (filter.relayId) {
      where.push('relay_id = ?')
      params.push(filter.relayId)
    }
    params.push(Math.max(1, Math.min(filter.limit ?? 100, 1000)))
    const rows = this.db
      .prepare(`SELECT * FROM wa_master_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...params) as EventRow[]
    return rows.map(toEvent)
  }

  /** Total processed turns across workers (the overview counter). */
  totalTurns(): number {
    const row = this.db.prepare(`SELECT COALESCE(SUM(turns), 0) AS n FROM wa_workers`).get() as { n: number }
    return row?.n ?? 0
  }

  /** Remove one worker and its tasks/instructions/events (forget-contact path). */
  deleteWorker(jid: string): void {
    const txn = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM wa_workers WHERE jid = ?`).run(jid)
      this.db.prepare(`DELETE FROM wa_worker_tasks WHERE worker_jid = ?`).run(jid)
      this.db.prepare(`DELETE FROM wa_instructions WHERE scope_key = ?`).run(`worker:${jid}`)
      this.db.prepare(`DELETE FROM wa_master_events WHERE worker_jid = ?`).run(jid)
    })
    txn()
  }
}
