import { BrowserWindow } from 'electron'
import { IPC, WorkspaceIdSchema } from '@shared/ipc'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class WorkspaceHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.workspaceSwitch, (e, ws: string) => {
      if (!this.deps.workspaceManager) return
      const validWs = WorkspaceIdSchema.parse(ws)
      const windows = BrowserWindow.getAllWindows()
      this.deps.workspaceManager.switch(validWs, windows)
      if (!e.sender.isDestroyed()) {
        this.deps.workspaceService.trackWindow(e.sender.id, validWs)
      }
    })

    this.handle(IPC.workspaceGetActive, () => this.deps.workspaceManager?.getActive() ?? 'assistant')
  }
}
