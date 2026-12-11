import type { Statement } from 'better-sqlite3'
import { createLogger } from '@shared/logger'
import type { DatabaseService } from '../../core/DatabaseService'
import type { RegistryPackage, RegistryRemote, RegistryServer } from '../../marketplace/mcpRegistryClient'
import type { McpHealthRecord, McpHealthState } from '../../contracts'

const log = createLogger('mcp:registry:repo')

interface RegistryRow {
  name: string
  version: string | null
  status: string
  publisher: string | null
  description: string | null
  repository_url: string | null
  website_url: string | null
  packages_json: string | null
  remotes_json: string | null
  updated_at: number | null
  synced_at: number
}

interface SyncRow {
  last_synced_at: number | null
  high_water_at: number | null
  last_error: string | null
  server_count: number
}

interface HealthRow {
  id: string
  health_state: string | null
  last_ok_at: number | null
  last_error: string | null
  error_count: number | null
  call_count: number | null
  p50_latency_ms: number | null
  tool_surface_hash: string | null
  risk_score: number | null
  risk_band: string | null
  pinned_version: string | null
}

/**
 * Prepared-statement wrapper over `mcp_registry` / `mcp_registry_sync` (the local
 * mirror of the official MCP registry) and the health/provenance columns on
 * `marketplace`.
 *
 * The registry mirror exists because the upstream registry offers no uptime or
 * durability guarantee, so it must never be a live dependency of an agent turn:
 * discovery reads THIS, and syncing happens in the background.
 *
 * Mirrors the other db/repositories — statements prepared once, named `@params`,
 * explicit column lists, row mappers that return null rather than throw.
 */
export class McpRegistryRepository {
  private readonly upsertStmt: Statement
  private readonly getStmt: Statement
  private readonly listStmt: Statement
  private readonly namesStmt: Statement
  private readonly countStmt: Statement
  private readonly deleteStmt: Statement
  private readonly syncGetStmt: Statement
  private readonly syncSetStmt: Statement
  private readonly healthGetStmt: Statement
  private readonly healthSetStmt: Statement
  private readonly approvalSetStmt: Statement

  constructor(db: DatabaseService) {
    const COLS =
      'name, version, status, publisher, description, repository_url, website_url, packages_json, remotes_json, updated_at, synced_at'
    this.upsertStmt = db.raw.prepare(
      `INSERT INTO mcp_registry (${COLS})
       VALUES (@name, @version, @status, @publisher, @description, @repositoryUrl, @websiteUrl,
               @packagesJson, @remotesJson, @updatedAt, @syncedAt)
       ON CONFLICT(name) DO UPDATE SET
         version = excluded.version, status = excluded.status, publisher = excluded.publisher,
         description = excluded.description, repository_url = excluded.repository_url,
         website_url = excluded.website_url, packages_json = excluded.packages_json,
         remotes_json = excluded.remotes_json, updated_at = excluded.updated_at,
         synced_at = excluded.synced_at`
    )
    this.getStmt = db.raw.prepare(`SELECT ${COLS} FROM mcp_registry WHERE name = ?`)
    // Deleted entries are EXCLUDED from browse by default: 'deleted' is the
    // registry's signal for spam/malware/illegal content, so it must not be a
    // candidate. The row is kept (not dropped) so an already-installed server
    // whose status flipped can still be detected and quarantined.
    this.listStmt = db.raw.prepare(
      `SELECT ${COLS} FROM mcp_registry WHERE status != 'deleted' ORDER BY (updated_at IS NULL) ASC, COALESCE(updated_at, 0) DESC LIMIT ?`
    )
    this.namesStmt = db.raw.prepare(`SELECT name FROM mcp_registry`)
    this.countStmt = db.raw.prepare(`SELECT COUNT(*) AS n FROM mcp_registry`)
    this.deleteStmt = db.raw.prepare(`DELETE FROM mcp_registry WHERE name = ?`)

    this.syncGetStmt = db.raw.prepare(
      `SELECT last_synced_at, high_water_at, last_error, server_count FROM mcp_registry_sync WHERE id = 1`
    )
    this.syncSetStmt = db.raw.prepare(
      `INSERT INTO mcp_registry_sync (id, last_synced_at, high_water_at, last_error, server_count)
       VALUES (1, @lastSyncedAt, @highWaterAt, @lastError, @serverCount)
       ON CONFLICT(id) DO UPDATE SET
         last_synced_at = excluded.last_synced_at,
         -- Never move the high-water mark BACKWARD: a partial sync that saw only
         -- older entries must not cause the next incremental request to re-ask for
         -- everything, and a failed sync must not lose the mark entirely.
         high_water_at = MAX(COALESCE(mcp_registry_sync.high_water_at, 0), COALESCE(excluded.high_water_at, 0)),
         last_error = excluded.last_error,
         server_count = excluded.server_count`
    )

    const HEALTH_COLS =
      'id, health_state, last_ok_at, last_error, error_count, call_count, p50_latency_ms, tool_surface_hash, risk_score, risk_band, pinned_version'
    this.healthGetStmt = db.raw.prepare(`SELECT ${HEALTH_COLS} FROM marketplace WHERE id = ?`)
    this.healthSetStmt = db.raw.prepare(
      `UPDATE marketplace SET
         health_state = @healthState,
         last_ok_at = COALESCE(@lastOkAt, last_ok_at),
         last_error = @lastError,
         error_count = @errorCount,
         p50_latency_ms = COALESCE(@latencyMs, p50_latency_ms),
         updated_at = @now
       WHERE id = @id`
    )
    this.approvalSetStmt = db.raw.prepare(
      `UPDATE marketplace SET
         tool_surface_hash = @surfaceHash,
         risk_score = @riskScore,
         risk_band = @riskBand,
         pinned_version = @pinnedVersion,
         updated_at = @now
       WHERE id = @id`
    )
  }

  // ── registry mirror ────────────────────────────────────────────────────────

  upsert(server: RegistryServer, syncedAt = Date.now()): void {
    this.upsertStmt.run({
      name: server.name,
      version: server.version || null,
      status: server.status || 'active',
      publisher: server.publisher || null,
      description: server.description || null,
      repositoryUrl: server.repositoryUrl ?? null,
      websiteUrl: server.websiteUrl ?? null,
      packagesJson: JSON.stringify(server.packages ?? []),
      remotesJson: JSON.stringify(server.remotes ?? []),
      updatedAt: server.updatedAt ?? null,
      syncedAt
    })
  }

  upsertMany(servers: readonly RegistryServer[], syncedAt = Date.now()): number {
    let n = 0
    for (const s of servers) {
      try {
        this.upsert(s, syncedAt)
        n += 1
      } catch (err) {
        // One malformed entry must not abort a whole sync.
        log.warn('registry upsert failed for', s.name, err)
      }
    }
    return n
  }

  get(name: string): RegistryServer | undefined {
    const row = this.getStmt.get(name) as RegistryRow | undefined
    return row ? (toServer(row) ?? undefined) : undefined
  }

  list(limit = 500): RegistryServer[] {
    const rows = this.listStmt.all(Math.max(1, Math.min(2000, Math.floor(limit)))) as RegistryRow[]
    return rows.map(toServer).filter((s): s is RegistryServer => s !== null)
  }

  /** Every cached name — the corpus the typosquat check compares against. */
  names(): string[] {
    return (this.namesStmt.all() as Array<{ name: string }>).map((r) => r.name)
  }

  count(): number {
    return ((this.countStmt.get() as { n: number } | undefined)?.n ?? 0)
  }

  remove(name: string): void {
    this.deleteStmt.run(name)
  }

  // ── sync bookkeeping ──────────────────────────────────────────────────────

  syncState(): { lastSyncedAt?: number; highWaterAt?: number; lastError?: string; serverCount: number } {
    const row = this.syncGetStmt.get() as SyncRow | undefined
    if (!row) return { serverCount: 0 }
    return {
      ...(row.last_synced_at ? { lastSyncedAt: row.last_synced_at } : {}),
      ...(row.high_water_at ? { highWaterAt: row.high_water_at } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      serverCount: row.server_count ?? 0
    }
  }

  recordSync(opts: { highWaterAt?: number; error?: string; serverCount: number }): void {
    this.syncSetStmt.run({
      lastSyncedAt: Date.now(),
      highWaterAt: opts.highWaterAt ?? null,
      lastError: opts.error ?? null,
      serverCount: Math.max(0, Math.floor(opts.serverCount))
    })
  }

  // ── install health + approval provenance ──────────────────────────────────

  health(id: string): McpHealthRecord | undefined {
    const row = this.healthGetStmt.get(id) as HealthRow | undefined
    if (!row) return undefined
    return {
      id: row.id,
      state: toHealthState(row.health_state),
      ...(row.last_ok_at ? { lastOkAt: row.last_ok_at } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      errorCount: row.error_count ?? 0,
      callCount: row.call_count ?? 0,
      ...(row.p50_latency_ms === null ? {} : { latencyMs: row.p50_latency_ms }),
      ...(row.tool_surface_hash ? { toolSurfaceHash: row.tool_surface_hash } : {}),
      ...(row.risk_score === null ? {} : { riskScore: row.risk_score }),
      ...(row.risk_band ? { riskBand: row.risk_band } : {}),
      ...(row.pinned_version ? { pinnedVersion: row.pinned_version } : {})
    }
  }

  setHealth(
    id: string,
    patch: { state: McpHealthState; lastOkAt?: number; lastError?: string; errorCount: number; latencyMs?: number }
  ): void {
    this.healthSetStmt.run({
      id,
      healthState: patch.state,
      lastOkAt: patch.lastOkAt ?? null,
      lastError: patch.lastError ?? null,
      errorCount: Math.max(0, Math.floor(patch.errorCount)),
      latencyMs: patch.latencyMs === undefined ? null : Math.max(0, Math.floor(patch.latencyMs)),
      now: Date.now()
    })
  }

  /** Record the terms an install was APPROVED under, so drift is detectable. */
  setApproval(
    id: string,
    approval: { surfaceHash: string; riskScore: number; riskBand: string; pinnedVersion?: string }
  ): void {
    this.approvalSetStmt.run({
      id,
      surfaceHash: approval.surfaceHash || null,
      riskScore: approval.riskScore,
      riskBand: approval.riskBand,
      pinnedVersion: approval.pinnedVersion ?? null,
      now: Date.now()
    })
  }
}

function toHealthState(raw: string | null): McpHealthState {
  return raw === 'degraded' || raw === 'quarantined' ? raw : 'ok'
}

function jsonArray<T>(raw: string | null, label: string, name: string): T[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch (err) {
    log.warn(`bad ${label} for`, name, err)
    return []
  }
}

function toServer(row: RegistryRow): RegistryServer | null {
  if (!row.name) return null
  return {
    name: row.name,
    description: row.description ?? '',
    version: row.version ?? '',
    status: row.status || 'active',
    publisher: row.publisher ?? '',
    ...(row.repository_url ? { repositoryUrl: row.repository_url } : {}),
    ...(row.website_url ? { websiteUrl: row.website_url } : {}),
    packages: jsonArray<RegistryPackage>(row.packages_json, 'packages_json', row.name),
    remotes: jsonArray<RegistryRemote>(row.remotes_json, 'remotes_json', row.name),
    ...(row.updated_at === null ? {} : { updatedAt: row.updated_at })
  }
}
