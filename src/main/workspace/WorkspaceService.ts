import type { BrowserWindow } from 'electron'
import type { IslandController } from '../island/IslandController'
import type { WorkspaceId } from '@shared/types'
import { WorkspaceManager, type WorkspaceConfig } from './WorkspaceManager'

export type { WorkspaceConfig }

export class WorkspaceService {
  private readonly windowWorkspaces = new Map<number, WorkspaceId>()
  readonly manager: WorkspaceManager

  constructor(island: IslandController) {
    this.manager = new WorkspaceManager(island)
  }

  get active(): WorkspaceId {
    return this.manager.getActive()
  }

  getConfig(): WorkspaceConfig {
    return this.manager.getConfig()
  }

  getConfigFor(ws: WorkspaceId): WorkspaceConfig {
    return this.manager.getConfigFor(ws)
  }

  switch(ws: WorkspaceId, windows: BrowserWindow[]): void {
    this.manager.switch(ws, windows)
    for (const w of windows) {
      if (!w.isDestroyed()) this.windowWorkspaces.set(w.id, ws)
    }
  }

  maybeRoute(text: string, windows: BrowserWindow[]): boolean {
    return this.manager.maybeRoute(text, windows)
  }

  onBeforeSwitch(cb: (oldWorkspace: WorkspaceId) => void): void {
    this.manager.onBeforeSwitch = cb
  }

  getAllConfigs(): WorkspaceConfig[] {
    return this.manager.getAllConfigs()
  }

  getWindowWorkspace(windowId: number): WorkspaceId | undefined {
    return this.windowWorkspaces.get(windowId)
  }

  /** Structural match for RendererFanout's tracker interface. */
  getWorkspace(windowId: number): WorkspaceId | undefined {
    return this.windowWorkspaces.get(windowId)
  }

  setWindowWorkspace(windowId: number, ws: WorkspaceId): void {
    this.windowWorkspaces.set(windowId, ws)
  }

  /** Structural match for RendererFanout's tracker interface. */
  setWorkspace(windowId: number, ws: WorkspaceId): void {
    this.windowWorkspaces.set(windowId, ws)
  }

  removeWindow(windowId: number): void {
    this.windowWorkspaces.delete(windowId)
  }

  initExistingWindows(windows: BrowserWindow[]): void {
    const active = this.active
    for (const w of windows) {
      if (!w.isDestroyed()) this.windowWorkspaces.set(w.id, active)
    }
  }

  checkOwnership(senderId: number, requiredWorkspace?: WorkspaceId): boolean {
    if (!requiredWorkspace) return true
    const windowWs = this.windowWorkspaces.get(senderId)
    if (!windowWs) return false
    return windowWs === requiredWorkspace
  }

  /**
   * Convenience: map a window to its current workspace after a switch. Kept as
   * a free helper so other handlers don't have to reach into private state.
   */
  trackWindow(windowId: number, ws: WorkspaceId): void {
    this.windowWorkspaces.set(windowId, ws)
  }
}
