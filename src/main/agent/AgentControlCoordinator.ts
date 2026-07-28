import type { BrowserWindow } from 'electron'
import { createLogger } from '@shared/logger'
import type { AgentControl, AgentEvent, IslandMode, WorkspaceId } from '@shared/types'
import type { IBrowserController, IEventBus, IIslandController, IVoiceEngine } from '../contracts'

const log = createLogger('agent-control')

interface Deps {
  bus: IEventBus
  browser: IBrowserController
  island: IIslandController
  getMainWindow: () => BrowserWindow | null
  getIslandWindow: () => BrowserWindow | null
  /** Lazy voice-engine handle. Desktop control unlocked voice (narration); when
   *  it ends and the main window is restored, voice MUST be torn down — the
   *  invariant is "voice is only live while the app is minimized". Lazy so the
   *  coordinator doesn't depend on voice construction order. */
  getVoice: () => IVoiceEngine | null
  /** Current desktop-control mode (background=cua / foreground=xdotool), stamped
   *  onto the desktop `agent:control` signal so the overlay/live-tracks UI knows
   *  which engine is driving. Optional so tests / single-engine builds omit it. */
  getDesktopMode?: () => 'background' | 'foreground'
}

interface TaskControl {
  workspace: WorkspaceId
  prompt: string
  browser: boolean
  desktop: boolean
  whiteboard: boolean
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
   *  only when the LAST one ends. Non-null iff we're currently in desktop mode. */
  private savedIslandMode: IslandMode | null = null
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

  /** True iff any live task currently holds desktop control (derived from the
   *  task map itself, so it can never drift out of sync with a parallel set). */
  private hasDesktopTask(): boolean {
    for (const t of this.tasks.values()) if (t.desktop) return true
    return false
  }

  private onEvent(ev: AgentEvent): void {
    if (!('taskId' in ev)) return

    if (ev.type === 'started') {
      // Bound the map so a lost terminal event can't leak entries forever.
      if (this.tasks.size >= AgentControlCoordinator.MAX_TASKS) {
        const oldest = this.tasks.keys().next().value
        if (oldest !== undefined) this.tasks.delete(oldest)
      }
      this.tasks.set(ev.taskId, { workspace: ev.workspace, prompt: ev.title, browser: false, desktop: false, whiteboard: false })
      return
    }

    if (ev.type === 'tool_call') {
      this.applyToolActivity(ev.taskId, ev.name)
      return
    }

    // A SUBAGENT drives the same physical surfaces as its parent task (they run
    // under one task id / one window), but its tool use is reported as a
    // `subagent` event carrying `toolName`, not a top-level `tool_call`. Without
    // this, a subagent that opens the browser or controls the desktop never
    // revealed the browser pane / minimized to the island — the UI stayed put
    // while the machine was being driven. Route it through the SAME reveal path.
    if (ev.type === 'subagent') {
      if (ev.toolName) this.applyToolActivity(ev.taskId, ev.toolName)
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
        // Desktop mode minimized the whole app, so it MUST be restored once no
        // task still controls the desktop — recomputed from the live task map
        // (AFTER the delete above), so a lost/duplicated event can't strand the
        // window minimized via a drifting counter.
        if (!this.hasDesktopTask()) this.exitDesktopMode()
        this.emit({ surface: 'desktop', active: false, taskId: ev.taskId, workspace: t.workspace, mode: this.deps.getDesktopMode?.() })
      }
    }
  }

  /**
   * Apply a tool's physical-surface side effects for a task: reveal/hide the
   * embedded browser, or enter desktop-control mode, keyed off the tool name.
   * Shared by top-level `tool_call` events and subagent `toolName` activity so
   * both a parent agent and its subagents drive the same UI. Idempotent per
   * task via the browser/desktop flags on the task record.
   */
  private applyToolActivity(taskId: string, name: string): void {
    const t = this.tasks.get(taskId)
    if (!t) return
    if (name === 'browser_close') {
      // Agent explicitly closes the browser → hide it and revert the layout.
      if (t.browser) {
        t.browser = false
        this.deps.browser.show(false, t.workspace)
        this.emit({ surface: 'browser', active: false, taskId, workspace: t.workspace })
      }
    } else if (name.startsWith('browser_') && !t.browser) {
      t.browser = true
      // Scoped to the task's workspace — show() is a no-op for a workspace whose
      // view the renderer hasn't positioned (a background workspace), so this
      // never bleeds; the mounted BrowserView reveals it when that workspace is
      // actually viewed.
      this.deps.browser.show(true, t.workspace)
      this.emit({ surface: 'browser', active: true, taskId, workspace: t.workspace, prompt: t.prompt })
    } else if (name.startsWith('desktop_') && !t.desktop) {
      t.desktop = true
      // Only FOREGROUND control takes over the screen — hide the main window to
      // the Island pill and seize voice. BACKGROUND (cua) co-works WITHOUT
      // moving the real pointer or stealing focus, so it must NEVER minimize the
      // window; it only lights the co-work live-tracks panel via the emitted
      // signal below. `getDesktopMode` is the EFFECTIVE engine, so a background
      // request that fell back to xdotool (cua unavailable) still counts as
      // foreground and does take over. enterDesktopMode() self-guards against
      // double-entry, so this stays correct when several tasks control at once.
      const mode = this.deps.getDesktopMode?.()
      if (mode !== 'background') this.enterDesktopMode()
      this.emit({ surface: 'desktop', active: true, taskId, workspace: t.workspace, prompt: t.prompt, mode })
    } else if (isWhiteboardTool(name) && !t.whiteboard) {
      // First builtin `whiteboard_*` tool in the task → reveal the whiteboard
      // render surface. Mirrors the browser reveal (a right-docked pane, NOT a
      // window takeover like desktop control) and, like the browser, stays open
      // when the task ends so the user can inspect the finished diagram — the
      // renderer's close button hides it.
      t.whiteboard = true
      this.emit({ surface: 'whiteboard', active: true, taskId, workspace: t.workspace, prompt: t.prompt })
    }
  }

  private enterDesktopMode(): void {
    // Guard against double-entry: if we already saved a mode we're in desktop
    // mode, so don't re-capture savedIslandMode (which would clobber it).
    if (this.savedIslandMode !== null) return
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
    // Not in desktop mode (nothing saved) → nothing to restore.
    if (this.savedIslandMode === null) return
    // Restoring the main window ABORTS the minimized/voice mode, so tear voice
    // down FIRST — while the island window is still shown and owns playback, so
    // the `voice:flush` this triggers reliably stops any narration still
    // draining in its <audio> queue. Without this, the agent's last narration
    // sentence kept playing in the background after control ended and the app
    // came back to the foreground. `stop()` is a hard reset (flush TTS + drop
    // STT + cancel timers), matching the `restore` window-control path.
    try { this.deps.getVoice()?.stop() } catch (err) { log.warn('voice stop on desktop exit failed', err) }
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
    log.debug('exited desktop-control mode (voice stopped, main restored)')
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
