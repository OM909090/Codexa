import type { Statement } from 'better-sqlite3'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type {
  OrchRun,
  OrchSlice,
  OrchEdge,
  OrchFinding,
  OrchPhase,
  SliceStatus,
  FindingSeverity,
  FindingStatus
} from '@shared/orchestration'
import type { DatabaseService } from '../../core/DatabaseService'

/**
 * Persistence seam for the orchestration knowledge base. The
 * OrchestrationService depends on THIS interface, never the concrete SQLite
 * repository, so it degrades to an in-memory no-op when the db is unavailable.
 */
export interface OrchestrationPersistence {
  saveRun(run: OrchRun): void
  saveSlices(runId: string, slices: OrchSlice[]): void
  saveEdges(runId: string, edges: OrchEdge[]): void
  saveFindings(runId: string, findings: OrchFinding[]): void
  latestRun(): OrchRun | null
  slicesFor(runId: string): OrchSlice[]
  edgesFor(runId: string): OrchEdge[]
  findingsFor(runId: string): OrchFinding[]
  clearAll(): void
}

interface RunRow {
  id: string
  workspace: string | null
  root: string | null
  goal: string | null
  phase: string | null
  total_files: number | null
  total_loc: number | null
  slice_count: number | null
  finding_count: number | null
  report: string | null
  created_at: number | null
  updated_at: number | null
}
interface SliceRow {
  id: string
  name: string | null
  path: string | null
  file_count: number | null
  loc: number | null
  fan_in: number | null
  status: string | null
  summary: string | null
}
interface EdgeRow {
  src: string | null
  dst: string | null
  weight: number | null
}
interface FindingRow {
  id: string
  slice_id: string | null
  severity: string | null
  category: string | null
  title: string | null
  file: string | null
  line: number | null
  status: string | null
}

/**
 * Prepared-statement wrapper over the orchestration tables. All calls are
 * synchronous better-sqlite3 and run off the ReAct/wave loop, so they never
 * block agent turns. Writes are idempotent upserts keyed by id.
 */
export class OrchestrationRepository implements OrchestrationPersistence {
  private readonly upsertRun: Statement
  private readonly deleteSlices: Statement
  private readonly insertSlice: Statement
  private readonly deleteEdges: Statement
  private readonly insertEdge: Statement
  private readonly deleteFindings: Statement
  private readonly upsertFinding: Statement
  private readonly latestStmt: Statement
  private readonly slicesStmt: Statement
  private readonly edgesStmt: Statement
  private readonly findingsStmt: Statement

  constructor(private readonly db: DatabaseService) {
    this.upsertRun = db.raw.prepare(
      `INSERT INTO orch_runs
         (id, workspace, root, goal, phase, total_files, total_loc, slice_count, finding_count, report, created_at, updated_at)
       VALUES
         (@id, @workspace, @root, @goal, @phase, @totalFiles, @totalLoc, @sliceCount, @findingCount, @report, @createdAt, @updatedAt)
       ON CONFLICT(id) DO UPDATE SET
         phase=excluded.phase, total_files=excluded.total_files, total_loc=excluded.total_loc,
         slice_count=excluded.slice_count, finding_count=excluded.finding_count,
         report=excluded.report, updated_at=excluded.updated_at`
    )
    this.deleteSlices = db.raw.prepare(`DELETE FROM orch_slices WHERE run_id = ?`)
    this.insertSlice = db.raw.prepare(
      `INSERT INTO orch_slices (id, run_id, name, path, file_count, loc, fan_in, status, summary)
       VALUES (@id, @runId, @name, @path, @fileCount, @loc, @fanIn, @status, @summary)`
    )
    this.deleteEdges = db.raw.prepare(`DELETE FROM orch_edges WHERE run_id = ?`)
    this.insertEdge = db.raw.prepare(
      `INSERT INTO orch_edges (run_id, src, dst, weight) VALUES (@runId, @src, @dst, @weight)`
    )
    this.deleteFindings = db.raw.prepare(`DELETE FROM orch_findings WHERE run_id = ?`)
    this.upsertFinding = db.raw.prepare(
      `INSERT INTO orch_findings (id, run_id, slice_id, severity, category, title, file, line, status, created_at)
       VALUES (@id, @runId, @sliceId, @severity, @category, @title, @file, @line, @status, @createdAt)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, title=excluded.title, severity=excluded.severity`
    )
    this.latestStmt = db.raw.prepare(`SELECT * FROM orch_runs ORDER BY created_at DESC LIMIT 1`)
    this.slicesStmt = db.raw.prepare(`SELECT * FROM orch_slices WHERE run_id = ? ORDER BY fan_in DESC, loc DESC`)
    this.edgesStmt = db.raw.prepare(`SELECT src, dst, weight FROM orch_edges WHERE run_id = ?`)
    this.findingsStmt = db.raw.prepare(`SELECT * FROM orch_findings WHERE run_id = ? ORDER BY created_at ASC`)
  }

  saveRun(run: OrchRun): void {
    this.upsertRun.run({
      id: run.id,
      workspace: run.workspace,
      root: run.root,
      goal: run.goal,
      phase: run.phase,
      totalFiles: run.totalFiles,
      totalLoc: run.totalLoc,
      sliceCount: run.sliceCount,
      findingCount: run.findingCount,
      report: run.report ?? null,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt
    })
  }

  saveSlices(runId: string, slices: OrchSlice[]): void {
    const tx = this.db.raw.transaction((rows: OrchSlice[]) => {
      this.deleteSlices.run(runId)
      for (const s of rows) {
        this.insertSlice.run({
          id: s.id,
          runId,
          name: s.name,
          path: s.path,
          fileCount: s.fileCount,
          loc: s.loc,
          fanIn: s.fanIn,
          status: s.status,
          summary: s.summary ?? null
        })
      }
    })
    tx(slices)
  }

  saveEdges(runId: string, edges: OrchEdge[]): void {
    const tx = this.db.raw.transaction((rows: OrchEdge[]) => {
      this.deleteEdges.run(runId)
      for (const e of rows) this.insertEdge.run({ runId, src: e.src, dst: e.dst, weight: e.weight })
    })
    tx(edges)
  }

  saveFindings(runId: string, findings: OrchFinding[]): void {
    const tx = this.db.raw.transaction((rows: OrchFinding[]) => {
      // Replace the run's findings (same full-set persist as saveSlices/
      // saveEdges): `findings` is the service's complete accumulated set for the
      // run, so clearing first prevents stale rows from a prior persist lingering
      // and keeps orch_runs.finding_count in sync with the actual row count.
      this.deleteFindings.run(runId)
      for (const f of rows) {
        this.upsertFinding.run({
          id: f.id,
          runId,
          sliceId: f.sliceId,
          severity: f.severity,
          category: f.category,
          title: f.title,
          file: f.file ?? null,
          line: f.line ?? null,
          status: f.status,
          createdAt: Date.now()
        })
      }
    })
    tx(findings)
  }

  latestRun(): OrchRun | null {
    const row = this.latestStmt.get() as RunRow | undefined
    return row ? toRun(row) : null
  }

  slicesFor(runId: string): OrchSlice[] {
    return (this.slicesStmt.all(runId) as SliceRow[]).map(toSlice)
  }

  edgesFor(runId: string): OrchEdge[] {
    return (this.edgesStmt.all(runId) as EdgeRow[]).map((r) => ({
      src: r.src ?? '',
      dst: r.dst ?? '',
      weight: r.weight ?? 1
    }))
  }

  findingsFor(runId: string): OrchFinding[] {
    return (this.findingsStmt.all(runId) as FindingRow[]).map(toFinding)
  }

  clearAll(): void {
    this.db.raw.exec(
      `DELETE FROM orch_findings; DELETE FROM orch_edges; DELETE FROM orch_slices; DELETE FROM orch_runs;`
    )
  }
}

function toRun(r: RunRow): OrchRun {
  return {
    id: r.id,
    workspace: (isWorkspaceId(r.workspace) ? r.workspace : 'code') as WorkspaceId,
    root: r.root ?? '',
    goal: r.goal ?? '',
    phase: (r.phase as OrchPhase) ?? 'idle',
    totalFiles: r.total_files ?? 0,
    totalLoc: r.total_loc ?? 0,
    sliceCount: r.slice_count ?? 0,
    findingCount: r.finding_count ?? 0,
    report: r.report ?? undefined,
    createdAt: r.created_at ?? 0,
    updatedAt: r.updated_at ?? 0
  }
}

function toSlice(r: SliceRow): OrchSlice {
  return {
    id: r.id,
    name: r.name ?? r.id,
    path: r.path ?? '',
    fileCount: r.file_count ?? 0,
    loc: r.loc ?? 0,
    fanIn: r.fan_in ?? 0,
    status: (r.status as SliceStatus) ?? 'pending',
    summary: r.summary ?? undefined
  }
}

function toFinding(r: FindingRow): OrchFinding {
  return {
    id: r.id,
    sliceId: r.slice_id ?? '',
    severity: (r.severity as FindingSeverity) ?? 'info',
    category: r.category ?? 'general',
    title: r.title ?? '',
    file: r.file ?? undefined,
    line: r.line ?? undefined,
    status: (r.status as FindingStatus) ?? 'open'
  }
}
