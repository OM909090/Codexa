import type { BrowserWindow as ElectronBrowserWindow } from 'electron'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'
import type { ConfigService } from '../core/ConfigService'
import type { AgentEvent, WorkspaceId } from '@shared/types'
import { IPC, type ToolApprovalRequest } from '@shared/ipc'
import { redactSettingsSecrets } from '../security/InputSanitizer'

type BrowserWindow = ElectronBrowserWindow

export class ApprovalService {
  private readonly approvalGates = new Map<string, (approved: boolean) => void>()
  private readonly approvalTaskWorkspace = new Map<string, WorkspaceId>()

  constructor(
    _emit: (event: AgentEvent) => void,
    private readonly getAllWindows: () => BrowserWindow[],
    private readonly settings: ConfigService,
  ) {}

  installGate(
    registry: ToolRegistry,
    policy: 'auto' | 'confirm-destructive' | 'confirm-all'
  ): void {
    if (policy === 'auto') {
      registry.setApprovalGate(null)
      return
    }
    registry.setApprovalGate(async (approval) => {
      const scope = approval.scope ?? {
        workspace: 'assistant' as WorkspaceId,
        sessionId: '',
      }
      const req: ToolApprovalRequest = {
        workspace: scope.workspace,
        sessionId: scope.sessionId,
        taskId: approval.taskId,
        toolId: approval.toolId,
        toolName: approval.toolName,
        toolInput: approval.input,
        destructive: approval.destructive,
        reason: approval.destructive
          ? `Tool "${approval.toolName}" is destructive. Policy is "${policy}".`
          : `Policy is "${policy}", so Codexa asks before every tool call.`,
      }
      return this.requestApproval(req)
    }, policy === 'confirm-all' ? 'all' : 'destructive')
  }

  installVoiceGate(registry: ToolRegistry, voiceMode: 'auto' | 'plan'): void {
    if (voiceMode === 'auto') {
      registry.setApprovalGate(async (approval) => {
        if (approval.destructive) return false
        return true
      }, 'all')
      return
    }
    registry.setApprovalGate(async () => false, 'destructive')
  }

  resolveApproval(
    taskId: string,
    toolId: string,
    approved: boolean,
    requestingWorkspace?: WorkspaceId
  ): void {
    const key = `${taskId}:${toolId}`
    const resolve = this.approvalGates.get(key)
    if (resolve) {
      const ownerWs = this.approvalTaskWorkspace.get(taskId)
      if (requestingWorkspace && ownerWs && ownerWs !== requestingWorkspace) return
      this.approvalGates.delete(key)
      this.approvalTaskWorkspace.delete(taskId)
      resolve(approved)
    }
  }

  getVoiceMode(): 'auto' | 'plan' {
    return this.settings.get().voice.agentMode
  }

  setVoiceMode(mode: 'auto' | 'plan'): 'auto' | 'plan' {
    const next = this.settings.save({ voice: { agentMode: mode } })
    for (const w of this.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(IPC.settingsChanged, redactSettingsSecrets(next))
    }
    return next.voice.agentMode
  }

  private requestApproval(req: ToolApprovalRequest): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const key = `${req.taskId}:${req.toolId}`
      this.approvalTaskWorkspace.set(req.taskId, req.workspace)
      const timer = setTimeout(() => {
        this.approvalGates.delete(key)
        this.approvalTaskWorkspace.delete(req.taskId)
        resolve(false)
      }, 5 * 60_000)
      this.approvalGates.set(key, (approved: boolean) => {
        clearTimeout(timer)
        resolve(approved)
      })
      const windows = this.getAllWindows()
      for (const w of windows) {
        if (!w.isDestroyed()) w.webContents.send(IPC.toolApprovalRequest, req)
      }
    })
  }
}
