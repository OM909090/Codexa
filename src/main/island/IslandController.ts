import { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import type { IslandMode, IslandState, IslandStatus, WorkspaceId } from '@shared/types'

/**
 * Authoritative holder of the Dynamic Island state in the main process.
 * Any update is broadcast to every renderer (main window + island window) so
 * both stay perfectly in sync over IPC.
 */
export class IslandController {
  private _state: IslandState

  /** Read-only snapshot of the current island state. */
  get state(): IslandState {
    return this._state
  }

  constructor(mode: IslandMode, accent: string) {
    this._state = {
      status: 'idle',
      mode,
      caption: 'Ready',
      accent,
      workspace: 'assistant'
    }
  }

  private broadcast(): void {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) {
        try {
          w.webContents.send(IPC.islandState, this._state)
        } catch (err) {
          console.error('[island] broadcast failed:', err)
        }
      }
    }
  }

  /** Push the current state to a single window (e.g. on its first load). */
  pushTo(win: BrowserWindow): void {
    try {
      if (!win.isDestroyed()) win.webContents.send(IPC.islandState, this._state)
    } catch (err) {
      console.error('[island] pushTo failed:', err)
    }
  }

  update(patch: Partial<IslandState>): void {
    this._state = { ...this._state, ...patch }
    this.broadcast()
  }

  setStatus(status: IslandStatus, caption?: string): void {
    this.update({ status, ...(caption !== undefined ? { caption } : {}) })
  }

  setMode(mode: IslandMode): void {
    this.update({ mode })
  }

  setAccent(accent: string): void {
    this.update({ accent })
  }

  setWorkspace(workspace: WorkspaceId): void {
    this.update({ workspace })
  }

  broadcastVoiceState(status: string, caption: string): void {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) {
        try {
          w.webContents.send(IPC.voiceState, { status, caption })
        } catch (err) {
          console.error('[island] voiceState broadcast failed:', err)
        }
      }
    }
  }
}
