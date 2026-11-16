import { watch, type FSWatcher } from 'node:fs'
import { dirname, join } from 'node:path'
import { createLogger, logEvent } from '@shared/logger'

const log = createLogger('mcp:config-watch')

/** The config file the owner (or an agent on the owner's behalf) edits. */
export const MCP_CONFIG_FILE = 'mcp-servers.json'

/** fs.watch fires several events per write (rename + change); coalesce them. */
const DEBOUNCE_MS = 750

/**
 * Watches the per-user MCP config file and reports changes so the composition
 * root can re-import it live — an agent writing one entry into
 * `~/.config/codexa/mcp-servers.json` must not require a restart to register, and
 * an owner deleting a stale entry must not leave a ghost in the tool catalog.
 *
 * It watches the containing DIRECTORY (the file may not exist yet) and filters to
 * the filename, so creating the file mid-session is still caught. The handler is
 * debounced and never throws: a restart of the file watcher must not take the app
 * down, and a partially-written file is handled by the strict JSON parser.
 */
export class McpConfigWatcher {
  private watcher: FSWatcher | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    /** Absolute path of the config file to watch (overridable for tests). */
    private readonly file: string,
    /** Called when the file looks settled; may be async. Never throws. */
    private readonly onChange: () => void | Promise<void>
  ) {}

  start(): void {
    if (this.watcher) return
    const dir = dirname(this.file)
    const filename = MCP_CONFIG_FILE
    try {
      const w = watch(dir, (_event, name) => {
        // filename is null on some platforms; when present, only react to the
        // config file itself (ignore siblings like the .bak files the owner keeps).
        if (name && name.toString() !== filename && name.toString() !== join('.', filename)) return
        this.schedule()
      })
      w.on('error', (err) => log.warn('config file watch error:', err instanceof Error ? err.message : String(err)))
      this.watcher = w
      log.info(`watching ${this.file} for MCP server changes`)
    } catch (err) {
      log.warn(`could not watch ${this.file}:`, err instanceof Error ? err.message : String(err))
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      logEvent('mcp', 'config_file_changed', { file: this.file })
      try {
        const res = this.onChange()
        if (res && typeof (res as Promise<void>).catch === 'function') {
          void (res as Promise<void>).catch((err) => swallowChange(err))
        }
      } catch (err) {
        swallowChange(err)
      }
    }, DEBOUNCE_MS)
  }

  dispose(): void {
    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {
        /* already closed */
      }
      this.watcher = null
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

function swallowChange(err: unknown): void {
  log.warn('mcp-servers.json re-import failed:', err instanceof Error ? err.message : String(err))
}
