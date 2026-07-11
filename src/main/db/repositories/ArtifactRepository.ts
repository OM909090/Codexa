import { randomUUID } from 'node:crypto'
import type { Statement, Transaction } from 'better-sqlite3'
import type { Artifact } from '@shared/ipc'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { DatabaseService } from '../../core/DatabaseService'

interface ArtifactRow {
  id: string
  scope: string
  workspace: string | null
  name: string
  kind: string | null
  content: string | null
  producer: string | null
  version: number
  created_at: number
  updated_at: number
}

/** Input for creating/overwriting a shared artifact. */
export interface ArtifactInput {
  scope: string
  workspace?: WorkspaceId
  name: string
  kind?: string
  content: string
  producer?: string
}

/** Hard cap on a single artifact's content — subagents can write large specs/
 *  results and there was previously no size validation before insert. */
const MAX_ARTIFACT_CONTENT_BYTES = 2 * 1024 * 1024 // 2 MiB

/**
 * Prepared-statement wrapper over the `artifacts` table. Artifacts are keyed by
 * `(scope, name)`; writing an existing name overwrites its content and bumps
 * `version` (latest kept — no full history). All calls are synchronous
 * better-sqlite3 and run off the ReAct loop (during subagent tool calls).
 */
export class ArtifactRepository {
  private readonly getStmt: Statement
  private readonly listStmt: Statement
  private readonly insertStmt: Statement
  private readonly updateStmt: Statement
  private readonly putTxn: Transaction

  constructor(db: DatabaseService) {
    this.getStmt = db.raw.prepare(`SELECT * FROM artifacts WHERE scope = ? AND name = ?`)
    this.listStmt = db.raw.prepare(`SELECT * FROM artifacts WHERE scope = ? ORDER BY updated_at DESC LIMIT ?`)
    this.insertStmt = db.raw.prepare(
      `INSERT INTO artifacts (id, scope, workspace, name, kind, content, producer, version, created_at, updated_at)
       VALUES (@id, @scope, @workspace, @name, @kind, @content, @producer, 1, @now, @now)`
    )
    this.updateStmt = db.raw.prepare(
      `UPDATE artifacts SET content = @content, kind = COALESCE(@kind, kind), producer = @producer,
         version = version + 1, updated_at = @now
       WHERE scope = @scope AND name = @name`
    )
    // get→branch→write as one atomic unit: without a transaction, a concurrent
    // writer could insert the same (scope,name) between our SELECT and INSERT
    // and trip the UNIQUE(scope,name) constraint, or interleave an update.
    this.putTxn = db.raw.transaction((input: ArtifactInput, content: string, now: number) => {
      const existing = this.getStmt.get(input.scope, input.name) as ArtifactRow | undefined
      if (existing) {
        this.updateStmt.run({
          scope: input.scope,
          name: input.name,
          content,
          kind: input.kind ?? null,
          producer: input.producer ?? null,
          now
        })
      } else {
        this.insertStmt.run({
          id: randomUUID(),
          scope: input.scope,
          workspace: input.workspace ?? null,
          name: input.name,
          kind: input.kind ?? null,
          content,
          producer: input.producer ?? null,
          now
        })
      }
    })
  }

  /** Create or overwrite an artifact; returns the resulting row. */
  put(input: ArtifactInput): Artifact {
    const now = Date.now()
    const content = clampArtifactContent(input.content)
    this.putTxn(input, content, now)
    return this.get(input.scope, input.name) as Artifact
  }

  get(scope: string, name: string): Artifact | undefined {
    const row = this.getStmt.get(scope, name) as ArtifactRow | undefined
    return row ? toArtifact(row) : undefined
  }

  list(scope: string, limit = 100): Artifact[] {
    const rows = this.listStmt.all(scope, clamp(limit)) as ArtifactRow[]
    return rows.map(toArtifact)
  }
}

function clamp(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 100
  return Math.min(Math.floor(v), 1000)
}

/** Truncate at the byte-size cap so an unbounded write can't grow a row without
 *  limit (subagents write specs/results here that could otherwise be huge). */
function clampArtifactContent(content: string): string {
  if (Buffer.byteLength(content, 'utf8') <= MAX_ARTIFACT_CONTENT_BYTES) return content
  let buf = Buffer.from(content, 'utf8').subarray(0, MAX_ARTIFACT_CONTENT_BYTES)
  while (buf.length > 0 && (buf[buf.length - 1]! & 0xc0) === 0x80) buf = buf.subarray(0, buf.length - 1)
  return `${buf.toString('utf8')}\n… [truncated]`
}

function toArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    scope: row.scope,
    workspace: (isWorkspaceId(row.workspace) ? row.workspace : undefined) as WorkspaceId | undefined,
    name: row.name,
    kind: row.kind ?? undefined,
    content: row.content ?? '',
    producer: row.producer ?? undefined,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}
