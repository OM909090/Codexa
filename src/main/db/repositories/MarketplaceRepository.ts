import type { Statement } from 'better-sqlite3'
import type { MarketplaceRecord } from '../../contracts'
import type { DatabaseService } from '../../core/DatabaseService'
import { createLogger } from '@shared/logger'

const log = createLogger('marketplace:repo')

interface Row {
  id: string
  type: string
  name: string
  description: string | null
  source: string | null
  install_json: string | null
  enabled: number
  installed_at: number
  updated_at: number
}

/**
 * Prepared-statement wrapper over the `marketplace` table — the registry of
 * installed MCP servers + skills. Stores metadata only; the runtime (McpService
 * / skill injection) acts on it. Mirrors the other db/repositories.
 */
export class MarketplaceRepository {
  private readonly listStmt: Statement
  private readonly getStmt: Statement
  private readonly getBodyStmt: Statement
  private readonly upsertStmt: Statement
  private readonly setEnabledStmt: Statement
  private readonly removeStmt: Statement

  constructor(db: DatabaseService) {
    // EXPLICIT column list, not `SELECT *`: the `body` column holds full SKILL.md
    // markdown and `list()` is a per-agent-turn hot path. Selecting it here would
    // pull (and then deserialize) every installed skill's entire body on every
    // turn. Bodies load on demand via `getBody`.
    const META_COLS = 'id, type, name, description, source, install_json, enabled, installed_at, updated_at'
    this.listStmt = db.raw.prepare(`SELECT ${META_COLS} FROM marketplace ORDER BY installed_at ASC`)
    this.getStmt = db.raw.prepare(`SELECT ${META_COLS} FROM marketplace WHERE id = ?`)
    this.getBodyStmt = db.raw.prepare(`SELECT body FROM marketplace WHERE id = ?`)
    this.upsertStmt = db.raw.prepare(
      `INSERT INTO marketplace (id, type, name, description, source, install_json, enabled, installed_at, updated_at, body)
       VALUES (@id, @type, @name, @description, @source, @installJson, @enabled, @installedAt, @updatedAt, @body)
       ON CONFLICT(id) DO UPDATE SET
         type = excluded.type, name = excluded.name, description = excluded.description,
         source = excluded.source, install_json = excluded.install_json,
         enabled = excluded.enabled, updated_at = excluded.updated_at,
         -- Preserve an existing body when the incoming record carries none, so a
         -- metadata-only upsert (e.g. an enable/rescan) can never erase a body.
         body = COALESCE(excluded.body, marketplace.body)`
    )
    this.setEnabledStmt = db.raw.prepare(`UPDATE marketplace SET enabled = @enabled, updated_at = @updatedAt WHERE id = @id`)
    this.removeStmt = db.raw.prepare(`DELETE FROM marketplace WHERE id = ?`)
  }

  list(): MarketplaceRecord[] {
    return (this.listStmt.all() as Row[]).map(toRecord).filter((r): r is MarketplaceRecord => r !== null)
  }

  get(id: string): MarketplaceRecord | undefined {
    const row = this.getStmt.get(id) as Row | undefined
    return row ? toRecord(row) ?? undefined : undefined
  }

  upsert(rec: MarketplaceRecord): void {
    this.upsertStmt.run({
      id: rec.id,
      type: rec.type,
      name: rec.name,
      description: rec.description,
      source: rec.source ?? null,
      installJson: JSON.stringify(rec.install ?? {}),
      enabled: rec.enabled ? 1 : 0,
      installedAt: rec.installedAt,
      updatedAt: rec.updatedAt,
      // null (not '') so the COALESCE in the upsert preserves any stored body.
      body: typeof rec.body === 'string' && rec.body.length > 0 ? rec.body : null
    })
  }

  /** Full SKILL.md body for one record, loaded on demand (never by `list`). */
  getBody(id: string): string | undefined {
    const row = this.getBodyStmt.get(id) as { body: string | null } | undefined
    return row?.body ?? undefined
  }

  setEnabled(id: string, enabled: boolean): void {
    this.setEnabledStmt.run({ id, enabled: enabled ? 1 : 0, updatedAt: Date.now() })
  }

  remove(id: string): void {
    this.removeStmt.run(id)
  }
}

function toRecord(row: Row): MarketplaceRecord | null {
  if (row.type !== 'mcp' && row.type !== 'skill') return null
  let install: MarketplaceRecord['install'] = {}
  try {
    install = row.install_json ? (JSON.parse(row.install_json) as MarketplaceRecord['install']) : {}
  } catch (err) {
    log.warn('bad install_json for', row.id, err)
  }
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    description: row.description ?? '',
    source: row.source ?? undefined,
    install,
    enabled: row.enabled === 1,
    installedAt: row.installed_at,
    updatedAt: row.updated_at
  }
}
