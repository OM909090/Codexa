import type { Statement } from 'better-sqlite3'
import type { SwarmAgent, SwarmDocEntry, SwarmMessage, SwarmRun, SwarmTraceEntry } from '@shared/swarm'
import type { DatabaseService } from '../../core/DatabaseService'
import { corruptRow } from './rowGuard'

/**
 * Prepared-statement store for the swarm: one row per run, one per agent, one
 * per shared-document entry, one per message.
 *
 * The live run is authoritative in memory — this exists so a reopened panel (or
 * a restart) can still answer "what did the swarm do and why", which is the
 * whole point of keeping a shared progress document rather than passing prose
 * between agents. Writes are idempotent upserts keyed by id, so a mid-run
 * re-save is safe.
 */
export class SwarmRepository {
  private readonly upsertRunStmt: Statement
  private readonly upsertAgentStmt: Statement
  private readonly insertDocStmt: Statement
  private readonly insertMessageStmt: Statement
  private readonly latestRunStmt: Statement
  private readonly agentsStmt: Statement
  private readonly docStmt: Statement
  private readonly messagesStmt: Statement
  private readonly insertTraceStmt: Statement
  private readonly traceStmt: Statement
  private readonly clearStmts: Statement[]

  constructor(db: DatabaseService) {
    this.upsertRunStmt = db.raw.prepare(
      `INSERT INTO swarm_runs (id, root, goal, status, task_id, file_count, loc, created_at, updated_at)
       VALUES (@id, @root, @goal, @status, @taskId, @fileCount, @loc, @createdAt, @updatedAt)
       ON CONFLICT(id) DO UPDATE SET
         goal=excluded.goal, status=excluded.status, task_id=excluded.task_id,
         file_count=excluded.file_count, loc=excluded.loc, updated_at=excluded.updated_at`
    )
    this.upsertAgentStmt = db.raw.prepare(
      `INSERT INTO swarm_agents
         (id, run_id, session_id, role, task, scope, status, depends_on, capabilities, tools,
          steps, tokens_in, tokens_out, cost_usd, files_read, files_written,
          doc_writes, summary, error, started_at, ended_at)
       VALUES
         (@id, @runId, @sessionId, @role, @task, @scope, @status, @dependsOn, @capabilities, @tools,
          @steps, @tokensIn, @tokensOut, @costUsd, @filesRead, @filesWritten,
          @docWrites, @summary, @error, @startedAt, @endedAt)
       ON CONFLICT(id) DO UPDATE SET
         status=excluded.status, steps=excluded.steps, tokens_in=excluded.tokens_in,
         tokens_out=excluded.tokens_out, cost_usd=excluded.cost_usd,
         files_read=excluded.files_read, files_written=excluded.files_written,
         doc_writes=excluded.doc_writes, summary=excluded.summary, error=excluded.error,
         started_at=excluded.started_at, ended_at=excluded.ended_at,
         -- COALESCE so a mid-run re-save can never unlink the agent from its
         -- session; the link is assigned once at creation and is then immutable.
         session_id=COALESCE(excluded.session_id, swarm_agents.session_id)`
    )
    this.insertDocStmt = db.raw.prepare(
      `INSERT OR IGNORE INTO swarm_doc (id, run_id, section, author, title, body, refs, rev, at)
       VALUES (@id, @runId, @section, @author, @title, @body, @refs, @rev, @at)`
    )
    this.insertMessageStmt = db.raw.prepare(
      `INSERT OR IGNORE INTO swarm_messages (id, run_id, from_id, to_id, kind, text, at)
       VALUES (@id, @runId, @from, @to, @kind, @text, @at)`
    )
    this.latestRunStmt = db.raw.prepare(`SELECT * FROM swarm_runs ORDER BY created_at DESC LIMIT 1`)
    this.agentsStmt = db.raw.prepare(`SELECT * FROM swarm_agents WHERE run_id = ? ORDER BY rowid ASC`)
    this.docStmt = db.raw.prepare(`SELECT * FROM swarm_doc WHERE run_id = ? ORDER BY rev ASC LIMIT ?`)
    this.messagesStmt = db.raw.prepare(`SELECT * FROM swarm_messages WHERE run_id = ? ORDER BY at ASC LIMIT ?`)
    this.insertTraceStmt = db.raw.prepare(
      `INSERT OR IGNORE INTO swarm_trace (id, run_id, agent_id, kind, text, tool, is_error, at)
       VALUES (@id, @runId, @agentId, @kind, @text, @tool, @isError, @at)`
    )
    // Newest-last within the limit: a transcript reads forward in time, but when
    // it exceeds the cap the TAIL is what matters (what the agent did most
    // recently), so take the last N by time and re-sort ascending.
    //
    // `rowid` is aliased OUT of the inner query explicitly. A `SELECT *` derived
    // table does NOT expose the implicit rowid, so an outer `ORDER BY rowid` over
    // the subquery fails to prepare with "no such column: rowid". Carrying it as
    // `rid` gives the outer sort a real column and keeps the insertion-order
    // tiebreaker (trace `id` is a random UUID, so `at` alone is not stable within
    // the same millisecond).
    this.traceStmt = db.raw.prepare(
      `SELECT id, run_id, agent_id, kind, text, tool, is_error, at FROM (
         SELECT rowid AS rid, id, run_id, agent_id, kind, text, tool, is_error, at
         FROM swarm_trace WHERE agent_id = ? ORDER BY at DESC, rid DESC LIMIT ?
       ) ORDER BY at ASC, rid ASC`
    )
    this.clearStmts = [
      db.raw.prepare(`DELETE FROM swarm_trace`),
      db.raw.prepare(`DELETE FROM swarm_messages`),
      db.raw.prepare(`DELETE FROM swarm_doc`),
      db.raw.prepare(`DELETE FROM swarm_agents`),
      db.raw.prepare(`DELETE FROM swarm_runs`)
    ]
  }

  saveRun(run: SwarmRun): void {
    this.upsertRunStmt.run({
      id: run.id,
      root: run.root,
      goal: run.goal,
      status: run.status,
      taskId: run.taskId,
      fileCount: run.fileCount,
      loc: run.loc,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt
    })
  }

  saveAgent(agent: SwarmAgent): void {
    this.upsertAgentStmt.run({
      id: agent.id,
      runId: agent.runId,
      sessionId: agent.sessionId ?? null,
      role: agent.role,
      task: agent.task,
      scope: agent.scope,
      status: agent.status,
      dependsOn: JSON.stringify(agent.dependsOn ?? []),
      capabilities: JSON.stringify(agent.capabilities ?? []),
      tools: JSON.stringify(agent.tools ?? []),
      steps: agent.steps,
      tokensIn: agent.tokensIn,
      tokensOut: agent.tokensOut,
      costUsd: agent.costUsd,
      filesRead: JSON.stringify(agent.filesRead ?? []),
      filesWritten: JSON.stringify(agent.filesWritten ?? []),
      docWrites: agent.docWrites,
      summary: agent.summary ?? null,
      error: agent.error ?? null,
      startedAt: agent.startedAt ?? null,
      endedAt: agent.endedAt ?? null
    })
  }

  appendEntry(entry: SwarmDocEntry): void {
    this.insertDocStmt.run({
      id: entry.id,
      runId: entry.runId,
      section: entry.section,
      author: entry.author,
      title: entry.title,
      body: entry.body,
      refs: JSON.stringify(entry.refs ?? []),
      rev: entry.rev,
      at: entry.at
    })
  }

  saveMessage(message: SwarmMessage): void {
    this.insertMessageStmt.run({
      id: message.id,
      runId: message.runId,
      from: message.from,
      to: message.to,
      kind: message.kind,
      text: message.text,
      at: message.at
    })
  }

  latestRun(): SwarmRun | null {
    const row = this.latestRunStmt.get() as RunRow | undefined
    return row ? toRun(row) : null
  }

  agentsFor(runId: string): SwarmAgent[] {
    return (this.agentsStmt.all(runId) as AgentRow[]).map(toAgent)
  }

  entriesFor(runId: string, limit: number): SwarmDocEntry[] {
    return (this.docStmt.all(runId, limit) as DocRow[]).map(toDocEntry)
  }

  messagesFor(runId: string, limit: number): SwarmMessage[] {
    return (this.messagesStmt.all(runId, limit) as MessageRow[]).map(toMessage)
  }

  /**
   * Append one line of an agent's transcript.
   *
   * This is what makes a subagent's reasoning and actions — including the
   * model's THINKING (`kind: 'thought'`) — outlive the process. Before this the
   * only copy was a bounded in-memory Map, so a restart erased it.
   */
  appendTrace(runId: string, agentId: string, entry: SwarmTraceEntry): void {
    this.insertTraceStmt.run({
      id: entry.id,
      runId,
      agentId,
      kind: entry.kind,
      text: entry.text,
      tool: entry.tool ?? null,
      isError: entry.isError ? 1 : 0,
      at: entry.at
    })
  }

  /** One agent's persisted transcript, oldest first. */
  traceFor(agentId: string, limit: number): SwarmTraceEntry[] {
    return (this.traceStmt.all(agentId, limit) as TraceRow[]).map(toTrace)
  }

  clearAll(): void {
    for (const stmt of this.clearStmts) stmt.run()
  }
}

// ── row shapes ───────────────────────────────────────────────────────────────
interface RunRow {
  id: string
  root: string | null
  goal: string | null
  status: string | null
  task_id: string | null
  file_count: number | null
  loc: number | null
  created_at: number | null
  updated_at: number | null
}

interface AgentRow {
  id: string
  run_id: string
  session_id: string | null
  role: string | null
  task: string | null
  scope: string | null
  status: string | null
  depends_on: string | null
  capabilities: string | null
  tools: string | null
  steps: number | null
  tokens_in: number | null
  tokens_out: number | null
  cost_usd: number | null
  files_read: string | null
  files_written: string | null
  doc_writes: number | null
  summary: string | null
  error: string | null
  started_at: number | null
  ended_at: number | null
}

interface DocRow {
  id: string
  run_id: string
  section: string | null
  author: string | null
  title: string | null
  body: string | null
  refs: string | null
  rev: number | null
  at: number | null
}

interface MessageRow {
  id: string
  run_id: string
  from_id: string | null
  to_id: string | null
  kind: string | null
  text: string | null
  at: number | null
}

interface TraceRow {
  id: string
  run_id: string
  agent_id: string
  kind: string | null
  text: string | null
  tool: string | null
  is_error: number | null
  at: number | null
}

function toRun(row: RunRow): SwarmRun {
  return {
    id: row.id,
    root: row.root ?? '',
    goal: row.goal ?? '',
    status: (row.status as SwarmRun['status']) ?? 'idle',
    taskId: row.task_id ?? '',
    fileCount: row.file_count ?? 0,
    loc: row.loc ?? 0,
    createdAt: row.created_at ?? 0,
    updatedAt: row.updated_at ?? 0
  }
}

function toAgent(row: AgentRow): SwarmAgent {
  return {
    id: row.id,
    runId: row.run_id,
    role: row.role ?? '',
    task: row.task ?? '',
    scope: row.scope ?? '.',
    status: (row.status as SwarmAgent['status']) ?? 'failed',
    dependsOn: jsonArray(row.depends_on, 'swarm_agents.depends_on'),
    capabilities: jsonArray(row.capabilities, 'swarm_agents.capabilities') as SwarmAgent['capabilities'],
    tools: jsonArray(row.tools, 'swarm_agents.tools'),
    activity: '',
    steps: row.steps ?? 0,
    tokensIn: row.tokens_in ?? 0,
    tokensOut: row.tokens_out ?? 0,
    costUsd: row.cost_usd ?? 0,
    filesRead: jsonArray(row.files_read, 'swarm_agents.files_read'),
    filesWritten: jsonArray(row.files_written, 'swarm_agents.files_written'),
    docCursor: 0,
    docWrites: row.doc_writes ?? 0,
    docs: [],
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.started_at ? { startedAt: row.started_at } : {}),
    ...(row.ended_at ? { endedAt: row.ended_at } : {})
  }
}

function toDocEntry(row: DocRow): SwarmDocEntry {
  return {
    id: row.id,
    runId: row.run_id,
    section: row.section ?? 'progress',
    author: row.author ?? 'orchestrator',
    title: row.title ?? '',
    body: row.body ?? '',
    refs: jsonArray(row.refs, 'swarm_doc.refs'),
    rev: row.rev ?? 0,
    at: row.at ?? 0
  }
}

function toMessage(row: MessageRow): SwarmMessage {
  return {
    id: row.id,
    runId: row.run_id,
    from: row.from_id ?? 'orchestrator',
    to: row.to_id ?? 'orchestrator',
    kind: (row.kind as SwarmMessage['kind']) ?? 'progress',
    text: row.text ?? '',
    at: row.at ?? 0
  }
}

function toTrace(row: TraceRow): SwarmTraceEntry {
  return {
    id: row.id,
    at: row.at ?? 0,
    kind: isTraceKind(row.kind) ? row.kind : 'notice',
    text: row.text ?? '',
    ...(row.tool ? { tool: row.tool } : {}),
    ...(row.is_error ? { isError: true } : {})
  }
}

function isTraceKind(v: string | null): v is SwarmTraceEntry['kind'] {
  return v === 'thought' || v === 'text' || v === 'tool' || v === 'result' || v === 'notice' || v === 'awareness'
}

/** Decode a stored JSON string array, tolerating NULL and legacy values. */
function jsonArray(raw: string | null, label: string): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch (err) {
    return corruptRow(label, err, [])
  }
}
