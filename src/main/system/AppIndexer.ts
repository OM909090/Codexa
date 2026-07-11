import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createLogger } from '@shared/logger'
import type { AppEntry } from '@shared/ipc'
import type { IAppIndexer } from '../contracts'

const log = createLogger('app-indexer')

/** Standard freedesktop `.desktop` search paths on Linux. */
const APP_DIRS: readonly string[] = [
  '/usr/share/applications',
  '/usr/local/share/applications',
  join(homedir(), '.local/share/applications'),
  '/var/lib/flatpak/exports/share/applications'
]

/**
 * Indexes installed Linux desktop applications by parsing `.desktop` files.
 * Best-effort: unreadable dirs/files are skipped. Results are cached in memory
 * until `refresh()` is called again.
 */
export class AppIndexer implements IAppIndexer {
  private apps: AppEntry[] = []

  refresh(): AppEntry[] {
    const seen = new Map<string, AppEntry>()
    for (const dir of APP_DIRS) {
      let files: string[]
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.desktop'))
      } catch {
        continue
      }
      for (const file of files) {
        const entry = this.parse(join(dir, file))
        if (entry && !seen.has(entry.id)) seen.set(entry.id, entry)
      }
    }
    this.apps = Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name))
    log.info(`indexed ${this.apps.length} apps`)
    return this.apps
  }

  list(query?: string): AppEntry[] {
    if (!query) return this.apps
    const q = query.toLowerCase()
    return this.apps.filter((a) => a.name.toLowerCase().includes(q))
  }

  private parse(path: string): AppEntry | null {
    let content: string
    try {
      content = readFileSync(path, 'utf8')
    } catch {
      return null
    }
    const fields: Record<string, string> = {}
    let inEntry = false
    for (const raw of content.split('\n')) {
      const line = raw.trim()
      if (line === '[Desktop Entry]') { inEntry = true; continue }
      if (line.startsWith('[')) { inEntry = false; continue }
      if (!inEntry) continue
      const eq = line.indexOf('=')
      if (eq === -1) continue
      const key = line.slice(0, eq).trim()
      if (!fields[key]) fields[key] = line.slice(eq + 1).trim()
    }
    const name = fields.Name
    const exec = fields.Exec
    if (!name || !exec || fields.NoDisplay === 'true' || fields.Type !== 'Application') return null
    return {
      id: path,
      name,
      exec: exec.replace(/%[a-zA-Z]/g, '').trim(),
      icon: fields.Icon,
      categories: (fields.Categories ?? '').split(';').filter(Boolean)
    }
  }
}
