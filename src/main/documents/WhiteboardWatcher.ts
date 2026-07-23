import { watch, type FSWatcher } from 'node:fs'
import { createLogger, logEvent } from '@shared/logger'
import type { WorkspaceId } from '@shared/types'
import type { IEventBus } from '../contracts'

const log = createLogger('whiteboard-watch')

/** The per-workspace board file the canvas ⇄ file tools ⇄ MCP server all share. */
const WHITEBOARD_FILE = 'whiteboard.tldr'
/** fs.watch fires several events per write (rename + change); coalesce them. */
const DEBOUNCE_MS = 200

/**
 * Watches each workspace's `whiteboard.tldr` and emits `whiteboard:changed` when
 * it is written, so the OPEN whiteboard canvas reloads live — the diagram builds
 * up step-by-step as the agent draws (via the tldraw MCP server or the file
 * tools) instead of only appearing when the pane is reopened.
 *
 * It watches the workspace DIRECTORY (the board file may not exist yet) and
 * filters to the board filename, so a board created mid-session is still caught.
 */
export class WhiteboardWatcher {
  private readonly watchers: FSWatcher[] = []
  private readonly timers = new Map<WorkspaceId, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly bus: IEventBus,
    private readonly dirs: Record<WorkspaceId, string>
  ) {}

  start(): void {
    for (const [ws, dir] of Object.entries(this.dirs) as Array<[WorkspaceId, string]>) {
      try {
        const w = watch(dir, (_event, filename) => {
          // filename is null on some platforms; when present, only react to the
          // board file (ignore the many other files in the workspace folder).
          if (filename && filename.toString() !== WHITEBOARD_FILE) return
          this.schedule(ws)
        })
        // A watch error (dir removed / FS limit) must never crash the app — the
        // whiteboard just won't live-refresh for that workspace.
        w.on('error', (err) => log.warn(`whiteboard watch error (${ws}):`, err instanceof Error ? err.message : String(err)))
        this.watchers.push(w)
      } catch (err) {
        log.warn(`could not watch whiteboard dir for ${ws}:`, (err as Error).message)
      }
    }
    log.info(`watching ${this.watchers.length} workspace whiteboard file(s) for live updates`)
  }

  /** Coalesce the burst of fs events for one write into a single emit. */
  private schedule(ws: WorkspaceId): void {
    const prev = this.timers.get(ws)
    if (prev) clearTimeout(prev)
    this.timers.set(
      ws,
      setTimeout(() => {
        this.timers.delete(ws)
        logEvent('whiteboard', 'changed', { workspace: ws })
        this.bus.emit('whiteboard:changed', { workspace: ws })
      }, DEBOUNCE_MS)
    )
  }

  dispose(): void {
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {
        /* already closed */
      }
    }
    this.watchers.length = 0
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
  }
}
