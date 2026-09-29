import type { AgentControl, AgentEvent, WorkspaceId } from '@shared/types'
import type { IEventBus } from '../contracts'

interface Deps {
  bus: IEventBus
}

interface TaskControl {
  workspace: WorkspaceId
  prompt: string
  browser: boolean
  whiteboard: boolean
}

/**
 * Bridges the agent event stream to render-area reveals via a single
 * `agent:control` signal:
 *
 *   • `browser_engine_start` → reveal the BrowserOS view-only mirror pane so the
 *     owner can watch it work (BrowserOS renders EXTERNALLY; its live frames
 *     arrive over `browser:frame`). `browser_engine_stop` → hide it.
 *   • First `whiteboard_*` tool → reveal the whiteboard render pane.
 *
 * There is no in-process browser or desktop engine to drive here anymore — the
 * browser is BrowserOS (its own mcp__browseros__* tools) and native desktop
 * control is the Cua Driver MCP server, both driven directly by the
 * agent. This coordinator only reflects that activity into the UI, keeping the
 * orchestrator pure and the renderer reactive to one signal.
 */
export class AgentControlCoordinator {
  private readonly tasks = new Map<string, TaskControl>()
  /** Unsubscribe handle for the bus subscription (so this can be disposed). */
  private readonly unsub: () => void
  /** Hard cap on tracked tasks — a task whose terminal event is somehow lost
   *  (crash/dropped stream) would otherwise leak an entry forever. */
  private static readonly MAX_TASKS = 500

  constructor(private readonly deps: Deps) {
    this.unsub = this.deps.bus.on('agent:event', (ev) => this.onEvent(ev as AgentEvent))
  }

  dispose(): void {
    this.unsub()
    this.tasks.clear()
  }

  private onEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return

    if (ev.type === 'started') {
      // Bound the map so a lost terminal event can't leak entries forever.
      if (this.tasks.size >= AgentControlCoordinator.MAX_TASKS) {
        const oldest = this.tasks.keys().next().value
        if (oldest !== undefined) this.tasks.delete(oldest)
      }
      this.tasks.set(ev.taskId, { workspace: ev.workspace, prompt: ev.title, browser: false, whiteboard: false })
      return
    }

    if (ev.type === 'tool_call') {
      this.applyToolActivity(ev.taskId, ev.name)
      return
    }

    // A SUBAGENT drives the same surfaces as its parent task (one task id / one
    // window) but reports tool use as a `subagent` event carrying `toolName`, not
    // a top-level `tool_call`. Route it through the SAME reveal path.
    if (ev.type === 'subagent') {
      if (ev.toolName) this.applyToolActivity(ev.taskId, ev.toolName)
      return
    }

    // ONLY `done` releases the task. `error` is NOT terminal (the orchestrator
    // auto-resumes). The BrowserOS mirror + whiteboard are deliberately NOT
    // auto-hidden on `done` — they stay up so the owner can inspect the result
    // (the agent hides the browser with browser_engine_stop).
    if (ev.type === 'done') {
      this.tasks.delete(ev.taskId)
    }
  }

  /**
   * Apply a tool's render-area side effects for a task, keyed off the tool name.
   * Shared by top-level `tool_call` events and subagent `toolName` activity.
   * Idempotent per task via the browser/whiteboard flags on the task record.
   */
  private applyToolActivity(taskId: string, name: string): void {
    const t = this.tasks.get(taskId)
    if (!t) return
    if (name === 'browser_engine_stop') {
      // Agent closed BrowserOS → hide the view-only mirror pane.
      if (t.browser) {
        t.browser = false
        this.emit({ surface: 'browser', active: false, taskId, workspace: t.workspace })
      }
    } else if (name === 'browser_engine_start' && !t.browser) {
      // Agent opened BrowserOS → reveal the render-area mirror (view-only; live
      // frames arrive over `browser:frame`).
      t.browser = true
      this.emit({ surface: 'browser', active: true, taskId, workspace: t.workspace, prompt: t.prompt })
    } else if (isWhiteboardTool(name) && !t.whiteboard) {
      // First builtin `whiteboard_*` tool → reveal the whiteboard render pane. It
      // stays open when the task ends so the owner can inspect the diagram.
      t.whiteboard = true
      this.emit({ surface: 'whiteboard', active: true, taskId, workspace: t.workspace, prompt: t.prompt })
    }
  }

  private emit(control: AgentControl): void {
    this.deps.bus.emit('agent:control', control)
  }
}

/**
 * Whether a tool name belongs to the builtin whiteboard family (`whiteboard_*`).
 * Drawing is handled entirely by the builtin whiteboard tools (whiteboard_draw /
 * whiteboard_read) — there is no tldraw MCP server — so only the `whiteboard_`
 * prefix reveals the render pane.
 */
function isWhiteboardTool(name: string): boolean {
  return name.startsWith('whiteboard_')
}
