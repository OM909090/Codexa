import type Database from 'better-sqlite3'

export class WorkspaceStateRepository {
  constructor(private readonly db: Database.Database) {}

  get(key: string): string | null {
    try {
      const row = this.db.prepare(
        'SELECT value FROM workspace_state WHERE key = ?'
      ).get(key) as { value: string } | undefined
      return row?.value ?? null
    } catch {
      return null
    }
  }

  set(key: string, value: string): void {
    try {
      this.db.prepare(
        `INSERT INTO workspace_state (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(key, value, Date.now())
    } catch (e) {
      console.error('WorkspaceStateRepository.set:', e)
    }
  }

  delete(key: string): void {
    try {
      this.db.prepare('DELETE FROM workspace_state WHERE key = ?').run(key)
    } catch (e) {
      console.error('WorkspaceStateRepository.delete:', e)
    }
  }

  keys(): string[] {
    try {
      const rows = this.db.prepare('SELECT key FROM workspace_state').all() as Array<{ key: string }>
      return rows.map((r) => r.key)
    } catch {
      return []
    }
  }
}
