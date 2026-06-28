import { BrowserWindow } from 'electron'
import { IPC, SessionIdSchema, WorkspaceIdSchema, type SessionStateEntry, type SessionMessage } from '@shared/ipc'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class SessionHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.sessionRestore, async (e, sessionId: string) => {
      const parsed = SessionIdSchema.safeParse(sessionId)
      if (!parsed.success) throw new TypeError(`Invalid session id: ${parsed.error.message}`)
      if (!this.deps.db || !this.deps.workspaceManager) return

      const match = parsed.data.match(/^ws:(.+?)-[0-9a-f-]{36}$/)
      if (match) {
        const ws = WorkspaceIdSchema.safeParse(match[1])
        if (ws?.success && this.deps.workspaceManager) {
          this.deps.chat.setActiveSessionId?.(ws.data, parsed.data)
          const windows = BrowserWindow.getAllWindows()
          this.deps.workspaceManager.switch(ws.data, windows)
          if (!e.sender.isDestroyed()) {
            this.deps.workspaceService.trackWindow(e.sender.id, ws.data)
          }
          const messages = this.deps.db.getSessionMessages(parsed.data, 200).map((m) => ({
            role: m.role as 'user' | 'assistant',
            content: m.content,
            createdAt: m.created_at
          }))
          if (!e.sender.isDestroyed()) {
            e.sender.send(IPC.sessionHistory, parsed.data, messages)
          }
        }
      }
    })

    this.handle(IPC.sessionState, (): SessionStateEntry[] => this.deps.chat.listState())

    this.handle(IPC.sessionMessages, (e, sessionId: string): SessionMessage[] => {
      const parsed = SessionIdSchema.safeParse(sessionId)
      if (!parsed.success) throw new TypeError(`Invalid session id: ${parsed.error.message}`)
      if (!this.deps.db) return []

      const match = parsed.data.match(/^ws:(.+?)-[0-9a-f-]{36}$/)
      if (match) {
        const sessionWs = WorkspaceIdSchema.safeParse(match[1])
        if (sessionWs?.success && this.deps.workspaceManager) {
          const windowWs = this.deps.workspaceService.getWindowWorkspace(e.sender.id)
          if (!windowWs) {
            throw new TypeError('Access denied: window has no registered workspace')
          }
          if (sessionWs.data !== windowWs) {
            throw new TypeError('Access denied: session does not belong to this window\'s workspace')
          }
        }
      }
      return this.deps.db.getSessionMessages(parsed.data, 60).map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
        createdAt: m.created_at
      }))
    })
  }
}
