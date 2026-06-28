import { IPC, ChatSendSchema, TaskIdSchema, WorkspaceIdSchema } from '@shared/ipc'
import { sanitizeUserInput } from '../security/InputSanitizer'
import { BaseHandler } from './BaseHandler'
import type { HandlerDeps } from './registerHandlers'

export class ChatHandler extends BaseHandler {
  constructor(private readonly deps: HandlerDeps) {
    super()
  }

  register(): void {
    this.handle(IPC.chatSend, (_e, text: string) => {
      const parsed = ChatSendSchema.safeParse(text)
      if (!parsed.success) throw new TypeError(`Invalid chat text: ${parsed.error.message}`)
      const taskId = this.deps.chat.start(sanitizeUserInput(parsed.data))
      return { taskId }
    }, { windowMs: 1000, maxCalls: 2 })

    this.handle(IPC.chatCancel, (_e, taskId: string) => {
      const parsed = TaskIdSchema.safeParse(taskId)
      if (!parsed.success) throw new TypeError(`Invalid task id: ${parsed.error.message}`)
      this.deps.chat.cancel(parsed.data)
    }, { windowMs: 1000, maxCalls: 2 })

    this.handle(IPC.chatSendWorkspace, (_e, workspace: string, text: string) => {
      const ws = WorkspaceIdSchema.parse(workspace)
      const parsed = ChatSendSchema.safeParse(text)
      if (!parsed.success) throw new TypeError(`Invalid chat text: ${parsed.error.message}`)
      const taskId = this.deps.chat.startInWorkspace(ws, sanitizeUserInput(parsed.data))
      return { taskId }
    })

    this.handle(IPC.chatCancelWorkspace, (_e, workspace: string) => {
      const ws = WorkspaceIdSchema.parse(workspace)
      this.deps.chat.cancelWorkspace(ws)
    })

    this.handle(IPC.toolApproval, (e, taskId: string, toolId: string, approved: boolean) => {
      const tid = TaskIdSchema.safeParse(taskId)
      if (!tid.success) throw new TypeError(`Invalid task id: ${tid.error.message}`)
      if (typeof toolId !== 'string' || !toolId) throw new TypeError('toolId must be a non-empty string')
      if (typeof approved !== 'boolean') throw new TypeError('approved must be boolean')
      const windowWs = !e.sender.isDestroyed() ? this.deps.workspaceService.getWindowWorkspace(e.sender.id) : undefined
      this.deps.chat.resolveApproval(tid.data, toolId, approved, windowWs)
    })
  }
}
