import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import type { DatabaseService } from '../core/DatabaseService'

export interface IndexedApp {
  id: string // .desktop basename (without extension)
  name: string
  exec: string // Exec line with field codes stripped
  icon: string
  categories: string
  source: string
}

const APP_DIRS = [
  '/usr/share/applications',
  '/usr/local/share/applications',
  '/var/lib/flatpak/exports/share/applications',
  '/var/lib/snapd/desktop/applications',
  join(homedir(), '.local/share/applications')
]

// Field codes per the Desktop Entry spec (https://specifications.freedesktop.org/desktop-entry-spec/latest/exec-variables.html).
// Strip before exec: %u, %U (single/all URLs), %f, %F (single/all files),
// %c, %i (icon name, no-op), %k (desktop file path, no-op), %d, %D (deprecated
// device), %n, %N (legacy name, no-op), %v, %m (deprecated). Anything else
// starting with % is preserved as a literal.
const FIELD_CODES = /%[uUfFick%dDnNvm]/g

/** Indexes installed Linux applications from .desktop files; caches in SQLite. */
export class AppIndexer {
  private apps: IndexedApp[] = []

  constructor(private readonly db: DatabaseService | null) {}

  /** Re-scan the filesystem and refresh the SQLite cache. */
  refresh(): IndexedApp[] {
    const byId = new Map<string, IndexedApp>()
    for (const dir of APP_DIRS) {
      if (!existsSync(dir)) continue
      let files: string[]
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.desktop'))
      } catch {
        continue
      }
      for (const file of files) {
        const app = this.parse(join(dir, file), dir)
        if (app) byId.set(app.id, app) // later dirs (user) override earlier (system)
      }
    }
    this.apps = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name))
    this.persist()
    return this.apps
  }

  private parse(path: string, source: string): IndexedApp | null {
    let content: string
    try {
      content = readFileSync(path, 'utf-8')
    } catch {
      return null
    }
    // Only the [Desktop Entry] group.
    const entry = content.split(/^\[/m).find((s) => s.startsWith('Desktop Entry]'))
    if (!entry) return null

    const get = (key: string): string | undefined => {
      const m = entry.match(new RegExp(`^${key}\\s*=\\s*(.*)$`, 'm'))
      return m?.[1]?.trim()
    }

    if ((get('Type') ?? 'Application') !== 'Application') return null
    if (get('NoDisplay') === 'true' || get('Hidden') === 'true') return null
    const name = get('Name')
    const exec = get('Exec')
    if (!name || !exec) return null

    return {
      id: basename(path, '.desktop'),
      name,
      exec: exec.replace(FIELD_CODES, '').replace(/\s+/g, ' ').trim(),
      icon: get('Icon') ?? '',
      categories: get('Categories') ?? '',
      source
    }
  }

  private persist(): void {
    if (!this.db) return
    try {
      const now = Date.now()
      const del = this.db.db.prepare('DELETE FROM app_index')
      const ins = this.db.db.prepare(
        'INSERT OR REPLACE INTO app_index (id,name,exec,icon,categories,source,updated_at) VALUES (?,?,?,?,?,?,?)'
      )
      const tx = this.db.db.transaction((apps: IndexedApp[]) => {
        del.run()
        for (const a of apps) ins.run(a.id, a.name, a.exec, a.icon, a.categories, a.source, now)
      })
      tx(this.apps)
    } catch {
      // DB unavailable (native module not rebuilt) — in-memory index still works.
    }
  }

  list(): IndexedApp[] {
    return this.apps
  }

  /** Case-insensitive fuzzy search by name (and id). */
  search(query: string, limit = 40): IndexedApp[] {
    const q = query.trim().toLowerCase()
    if (!q) return this.apps.slice(0, limit)
    const scored = this.apps
      .map((a) => ({ a, s: score(a, q) }))
      .filter((x) => x.s > 0)
      .sort((x, y) => y.s - x.s)
    return scored.slice(0, limit).map((x) => x.a)
  }

  /** Launch the best match for `query`. Returns the app launched, or null. */
  launch(query: string): IndexedApp | null {
    const [best] = this.search(query, 1)
    if (!best) return null
    // H-5: argv form instead of `sh -c`. The field-code strip at line 79
    // removed %u/%U/%f/etc., so the remaining tokens are safe to pass
    // directly as argv. This prevents a malicious .desktop file from
    // injecting shell metacharacters.
    const tokens = best.exec.split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return null
    const [bin, ...args] = tokens
    if (!bin) return null
    try {
      const child = spawn(bin, args, { detached: true, stdio: 'ignore' })
      child.on('error', (err) => {
        console.error(`[appindex] Failed to launch "${best.name}":`, err)
      })
      child.unref()
    } catch (err) {
      console.error(`[appindex] Failed to launch "${best.name}":`, err)
      return null
    }
    return best
  }
}

function score(a: IndexedApp, q: string): number {
  const name = a.name.toLowerCase()
  if (name === q) return 100
  if (name.startsWith(q)) return 80
  if (name.includes(q)) return 60
  if (a.id.toLowerCase().includes(q)) return 40
  return 0
}
