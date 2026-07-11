import type { BrowserWindow } from 'electron'
import { createLogger } from '@shared/logger'
import type { AgentControl, AgentEvent, IslandMode, WorkspaceId } from '@shared/types'
import type { IBrowserController, IEventBus, IIslandController } from '../contracts'

const log = createLogger('agent-control')

interface Deps {
  bus: IEventBus
  browser: IBrowserController
  island: IIslandController
  getMainWindow: () => BrowserWindow | null
  getIslandWindow: () => BrowserWindow | null
}

interface TaskControl {
  workspace: WorkspaceId
  prompt: string
  browser: boolean
  desktop: boolean
}

/**
 * Bridges the agent event stream to physical UI/runtime side-effects:
 *
 *   • First `browser_*` tool in a task  → reveal the embedded browser and tell
 *     the renderer to enter the split layout. On task end → hide + restore.
 *   • First `desktop_*` tool in a task  → minimize the app to the island, turn
 *     on voice, and flag desktop-control mode. On task end → restore + voice off.
 *
 * Centralizing this here keeps the orchestrator pure and the renderer reactive
 * to a single `agent:control` signal.
 */
export class AgentControlCoordinator {
  private readonly tasks = new Map<string, TaskControl>()
  /** Island mode saved when the FIRST desktop-control task started, restored
   *  only when the LAST one ends. */
  private savedIslandMode: IslandMode | null = null
  /** Set of task ids currently in desktop-control mode. Ref-counting prevents
   *  concurrent tasks from clobbering `savedIslandMode` or one task's end from
   *  prematurely restoring the window while another still controls the desktop. */
  private readonly desktopTasks = new Set<string>()

  constructor(private readonly deps: Deps) {
    this.deps.bus.on('agent:event', (ev) => this.onEvent(ev as AgentEvent))
  }

  private onEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return

    if (ev.type === 'started') {
      this.tasks.set(ev.taskId, { workspace: ev.workspace, prompt: ev.title, browser: false, desktop: false })
      return
    }

    if (ev.type === 'tool_call') {
      const t = this.tasks.get(ev.taskId)
      if (!t) return
      if (ev.name === 'browser_close') {
        // Agent explicitly closes the browser → hide it and revert the layout.
        if (t.browser) {
          t.browser = false
          this.deps.browser.show(false)
          this.emit({ surface: 'browser', active: false, taskId: ev.taskId, workspace: t.workspace })
        }
      } else if (ev.name.startsWith('browser_') && !t.browser) {
        t.browser = true
        this.deps.browser.show(true)
        this.emit({ surface: 'browser', active: true, taskId: ev.taskId, workspace: t.workspace, prompt: t.prompt })
      } else if (ev.name.startsWith('desktop_') && !t.desktop) {
        t.desktop = true
        this.desktopTasks.add(ev.taskId)
        this.enterDesktopMode()
        this.emit({ surface: 'desktop', active: true, taskId: ev.taskId, workspace: t.workspace, prompt: t.prompt })
      }
      return
    }

    if (ev.type === 'done' || ev.type === 'error') {
      const t = this.tasks.get(ev.taskId)
      if (!t) return
      this.tasks.delete(ev.taskId)
      // The embedded browser is NOT auto-closed when the task ends — the user
      // asked for it to stay open until they close it (via the UI close button)
      // or the agent closes it itself with `browser_close`. Leaving it up lets
      // the user keep inspecting/clipping the rendered result after the run.
      if (t.desktop) {
        // Desktop mode minimized the whole app, so it MUST be restored on end
        // or the window becomes unrecoverable — but only once the LAST
        // desktop-control task ends (ref-counted), so a concurrent task that
        // still controls the desktop isn't yanked out from under.
        this.desktopTasks.delete(ev.taskId)
        this.exitDesktopMode()
        this.emit({ surface: 'desktop', active: false, taskId: ev.taskId, workspace: t.workspace })
      }
    }
  }

  private enterDesktopMode(): void {
    // Only capture the saved mode + minimize on the 0→1 transition. A second
    // concurrent desktop task must not overwrite savedIslandMode (which was
    // already flipped to 'compact') with the current runtime mode.
    if (this.desktopTasks.size > 1) return
    const main = this.deps.getMainWindow()
    const island = this.deps.getIslandWindow()
    // Ensure the island is actually visible while it's the only surface — if
    // the user set island mode to "hidden", bump it to compact (runtime only,
    // not persisted) so the pill + restore control render instead of a blank
    // window. The prior mode is restored on exit.
    this.savedIslandMode = this.deps.island.state().mode
    if (this.savedIslandMode === 'hidden') this.deps.island.setMode('compact')
    if (main && !main.isDestroyed()) main.hide()
    if (island && !island.isDestroyed()) island.showInactive()
    // Barge-in on any in-flight spoken reply / hands-free follow-up window the
    // instant the agent seizes the desktop, so its narration doesn't queue
    // behind a prior turn and no follow-up mic opens mid-control. Emitted BEFORE
    // the caller's `agent:control` signal (which makes VoiceEngine begin speaking
    // this task's narration), so the flush-then-speak order is preserved. The
    // VoiceEngine also sets `agentActive` off the same `agent:control` event,
    // which suppresses follow-up autoCapture until control ends.
    this.deps.bus.emit('voice:flush')
    log.debug('entered desktop-control mode')
    // NOTE: we intentionally do NOT call voice.start() here. Narration is spoken
    // via the agent:control → VoiceEngine path; starting voice would flip the
    // state to "listening" and open a hot mic during autonomous control.
  }

  private exitDesktopMode(): void {
    // Only restore once the LAST desktop-control task has ended. While other
    // tasks still control the desktop, leave the app minimized to the island.
    if (this.desktopTasks.size > 0) return
    const main = this.deps.getMainWindow()
    const island = this.deps.getIslandWindow()
    // Restore the island to its configured mode. If the user runs a persistent
    // island, keep it shown; otherwise hide the window.
    const restore = this.savedIslandMode
    this.savedIslandMode = null
    if (restore && restore !== this.deps.island.state().mode) this.deps.island.setMode(restore)
    const keepIslandShown = (restore ?? this.deps.island.state().mode) === 'persistent'
    if (island && !island.isDestroyed() && !keepIslandShown) island.hide()
    if (main && !main.isDestroyed()) { main.show(); main.focus() }
  }

  private emit(control: AgentControl): void {
    this.deps.bus.emit('agent:control', control)
  }
}
