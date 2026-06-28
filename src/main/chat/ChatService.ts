import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { BrowserWindow as ElectronBrowserWindow } from 'electron'
import type { ToolRegistry } from '../agent/tools/ToolRegistry'
import type { Session, SessionRunResult } from '../agent/core/Session'
import { createSubAgentTool } from '../agent/tools/builtin/SubAgentTool'
import { createDelegationTools } from '../agent/tools/builtin/DelegateTool'
import type { Pipeline } from '../agent/core/PipelineRunner'
import { SkillStore } from '../agent/core/SkillStore'
import { VOICE_PROMPT, VOICE_PLAN_PROMPT } from '@shared/voice'
import { CONTROLLER_PROMPT, WORKSPACE_BASE_PROMPT } from '../agent/core/SystemPrompts'
import type { ConfigService } from '../core/ConfigService'
import type { DatabaseService } from '../core/DatabaseService'
import type { WorkspaceManager } from '../workspace/WorkspaceManager'
import type { AgentEvent, WorkspaceId, PlatformId } from '@shared/types'
import { sanitizeUserInput } from '../security/InputSanitizer'
import type { ApprovalService } from './ApprovalService'
import type { PipelineService } from './PipelineService'
import { ProviderService } from '../provider/ProviderService'
import { ToolService } from '../agent/tools/ToolService'
import { SessionService } from './SessionService'
import { MemoryService } from '../memory/MemoryService'

type BrowserWindow = ElectronBrowserWindow

export class ChatService {
  private readonly skillStore: SkillStore
  private readonly taskToSession = new Map<string, Session>()
  private readonly _providerService: ProviderService
  private readonly _toolService: ToolService
  private readonly _sessionService: SessionService

  constructor(
    private readonly settings: ConfigService,
    private readonly tools: ToolRegistry,
    private readonly emit: (event: AgentEvent) => void,
    db?: DatabaseService,
    private readonly workspaceManager?: WorkspaceManager,
    private readonly getAllWindows?: () => BrowserWindow[],
    private readonly approvalService?: ApprovalService,
    private readonly pipelineService?: PipelineService,
    providerService?: ProviderService,
    toolService?: ToolService,
    sessionService?: SessionService,
  ) {
    this.skillStore = new SkillStore()
    this.tools.setApprovalGate(null)

    this._providerService = providerService ?? new ProviderService()
    this._toolService = toolService ?? new ToolService(this.tools)
    this._sessionService = sessionService ?? new SessionService(db ?? null, new MemoryService(db ?? null))
  }

  listState() {
    return this._sessionService.listState()
  }

  getActiveSessionId(workspace: WorkspaceId): string | undefined {
    return this._sessionService.getActiveSessionId(workspace)
  }

  setActiveSessionId(workspace: WorkspaceId, sessionId: string): void {
    this._sessionService.setActiveSessionId(workspace, sessionId)
  }

  clearSessionMemory(workspace: WorkspaceId): void {
    this._sessionService.clearMemory(workspace)
  }

  private notifySessionCreated(sessionId: string): void {
    const windows = this.getAllWindows?.() ?? []
    this._sessionService.notifySessionCreated(sessionId, () => windows)
  }

  async runPipeline(
    pipeline: Pipeline,
    brief: string,
    parentTaskId: string
  ): Promise<{ runId: string }> {
    return this.pipelineService!.runPipeline(pipeline, brief, parentTaskId)
  }

  cancelPipeline(runId: string): void {
    this.pipelineService?.cancelPipeline(runId)
  }

  resolveApproval(taskId: string, toolId: string, approved: boolean, requestingWorkspace?: WorkspaceId): void {
    this.approvalService?.resolveApproval(taskId, toolId, approved, requestingWorkspace)
  }

  getVoiceAgentMode(): 'auto' | 'plan' {
    return this.approvalService?.getVoiceMode() ?? 'auto'
  }

  setVoiceAgentMode(mode: 'auto' | 'plan'): 'auto' | 'plan' {
    return this.approvalService?.setVoiceMode(mode) ?? mode
  }

  /**
   * Start a chat on the controller workspace. Input is sanitised at the IPC
   * boundary by ChatHandler — services trust caller-provided strings, so we
   * don't sanitise again here. If you call start() from a non-IPC path (test,
   * script), sanitise first.
   */
  start(text: string): string {
    return this.dispatchController(text, false, undefined, 'desktop')
  }

  startFromTelegram(text: string): string {
    // Telegram entry point is not IPC, so sanitise here.
    text = sanitizeUserInput(text)
    if (!this.settings.get().provider.apiKey) {
      const taskId = randomUUID()
      this.emit({
        workspace: 'assistant',
        sessionId: 'ws:assistant',
        type: 'started',
        taskId,
        title: 'No API key configured'
      })
      this.emit({
        workspace: 'assistant',
        sessionId: 'ws:assistant',
        type: 'error',
        taskId,
        message: 'No OpenRouter API key set. Add it in Settings → Provider.'
      })
      this.emit({
        workspace: 'assistant',
        sessionId: 'ws:assistant',
        type: 'done',
        taskId,
        reason: 'error'
      })
      return taskId
    }
    return this.dispatchController(text, false, undefined, 'telegram')
  }

  startVoiceTask(text: string, voiceEmit: (event: AgentEvent) => void): string {
    // Voice transcripts come from STT — not IPC, not sanitised. Apply here.
    return this.dispatchController(sanitizeUserInput(text), true, voiceEmit, 'desktop')
  }

  startInWorkspace(workspace: WorkspaceId, text: string): string {
    // IPC path — ChatHandler already sanitised. Don't double-sanitise.
    text = String(text ?? '')
    const taskId = randomUUID()
    const session = this._sessionService.getWorkspaceSession(workspace)
    this.taskToSession.set(taskId, session)
    void this.runWorkspaceSession(session, workspace, text, taskId, undefined)
      .catch((err) => {
        console.error(`[chat] Workspace session "${workspace}" failed:`, err)
      })
      .finally(() => this.taskToSession.delete(taskId))
    return taskId
  }

  cancel(taskId: string): void {
    this.taskToSession.get(taskId)?.cancel()
  }

  cancelWorkspace(workspace: WorkspaceId): void {
    this._sessionService.cancelWorkspace(workspace)
  }

  private dispatchController(
    text: string,
    isVoice: boolean,
    voiceEmit?: (event: AgentEvent) => void,
    platform: PlatformId = 'desktop'
  ): string {
    const taskId = randomUUID()
    const controller = this._sessionService.controller
    this.taskToSession.set(taskId, controller)
    void this.runController(controller, text, taskId, isVoice, voiceEmit, platform)
      .catch((err) => {
        console.error(`[chat] Controller session failed:`, err)
      })
      .finally(() => this.taskToSession.delete(taskId))
    return taskId
  }

  private wrapEmit(
    sessionId: string,
    model?: string,
    voiceEmit?: (event: AgentEvent) => void
  ): (event: AgentEvent) => void {
    return (event: AgentEvent) => {
      this.emit(event)
      voiceEmit?.(event)
      if (event.type === 'done' && event.usage) {
        this._sessionService.recordUsage(sessionId, event.usage.input, event.usage.output, model)
      }
    }
  }

  private async runController(
    controller: Session,
    text: string,
    taskId: string,
    isVoice: boolean,
    voiceEmit?: (event: AgentEvent) => void,
    platform: PlatformId = 'desktop'
  ): Promise<void> {
    const s = this.settings.get()
    if (!s.provider.apiKey) {
      this.emitNoKey(controller, taskId, voiceEmit)
      return
    }

    if (this.workspaceManager && this.getAllWindows) {
      this.workspaceManager.maybeRoute(text, this.getAllWindows())
    }

    const projectRoot = homedir()
    const provider = this._providerService.createClient(s)
    const capabilities = this._providerService.detectCapabilities(s.provider.model)
    const emit = this.wrapEmit(controller.id, s.provider.model, voiceEmit)

    const assistantTools = this.workspaceManager?.getConfigFor('assistant').allowedTools
    const controllerRegistry = this._toolService.filteredRegistry(
      assistantTools,
      this.approvalService,
      isVoice ? undefined : s.permissions.toolApprovalPolicy
    )
    if (isVoice) {
      const vm = this.approvalService?.getVoiceMode() ?? 'auto'
      this.approvalService?.installVoiceGate(controllerRegistry, vm)
    }
    if (platform === 'telegram' && this.settings.get().telegram.autoApprove) {
      controllerRegistry.setApprovalGate(null)
    }
    controllerRegistry.register(
      createSubAgentTool(provider, controllerRegistry, emit, taskId, projectRoot, s.provider.subagentModel, controller.scope)
    )
    for (const t of createDelegationTools({
      emit,
      controllerScope: controller.scope,
      run: (workspace, task, parentSignal) => this.delegate(workspace, task, parentSignal),
      listState: () => this._sessionService.listState()
    })) {
      controllerRegistry.register(t)
    }

    this._sessionService.persistSession(controller.id, text.slice(0, 120), 'assistant', undefined, platform)
    this._sessionService.ensureMemorySeeded(controller)
    this._sessionService.persistMessage(controller.id, 'user', text)
    this.notifySessionCreated(controller.id)

    const ltmContext = this._sessionService.buildLtmContext(text, 'assistant')
    const planPrompt = isVoice && this.getVoiceAgentMode() === 'plan' ? VOICE_PLAN_PROMPT : ''
    const basePrompt = isVoice ? VOICE_PROMPT : CONTROLLER_PROMPT
    const skillsPrompt = this.skillStore.promptForWorkspace('assistant')
    const systemPrompt = [basePrompt, planPrompt, ltmContext, skillsPrompt].filter(Boolean).join('\n\n')

    const result = await controller.run({
      task: text,
      taskId,
      provider,
      registry: controllerRegistry,
      systemPrompt,
      capabilities,
      projectRoot,
      emit
    })
    this._sessionService.persistMessage(controller.id, 'assistant', result.text || '(task complete)')
  }

  private delegate(workspace: WorkspaceId, task: string, parentSignal: AbortSignal): Promise<SessionRunResult> {
    const session = this._sessionService.getWorkspaceSession(workspace)
    return this.runWorkspaceSession(session, workspace, task, randomUUID(), parentSignal)
  }

  private async runWorkspaceSession(
    session: Session,
    workspace: WorkspaceId,
    text: string,
    taskId: string,
    parentSignal?: AbortSignal
  ): Promise<SessionRunResult> {
    const s = this.settings.get()
    if (!s.provider.apiKey) {
      this.emitNoKey(session, taskId)
      return { taskId, text: 'No API key configured.', toolCount: 0, ok: false }
    }

    const projectRoot = homedir()
    const wsModel = this._providerService.getSubagentModel(s)
    const provider = this._providerService.createClient(s, wsModel)
    const capabilities = this._providerService.detectCapabilities(wsModel)
    const emit = this.wrapEmit(session.id, wsModel)

    const cfg = this.workspaceManager?.getConfigFor(workspace)
    const registry = this._toolService.filteredRegistry(
      cfg?.allowedTools,
      this.approvalService,
      s.permissions.toolApprovalPolicy
    )
    if (!cfg?.allowedTools || cfg.allowedTools.includes('spawn_subagent')) {
      registry.register(
        createSubAgentTool(provider, registry, emit, taskId, projectRoot, s.provider.subagentModel, session.scope)
      )
    }

    const ltmContext = this._sessionService.buildLtmContext(text, workspace)
    const skillsPrompt = this.skillStore ? this.skillStore.promptForWorkspace(workspace) : ''
    const addon = cfg?.systemPromptAddon ?? ''
    const systemPrompt = [WORKSPACE_BASE_PROMPT, addon, ltmContext, skillsPrompt].filter(Boolean).join('\n\n')

    const platform = workspace === 'code' ? 'code_editor' : 'desktop'
    this._sessionService.persistSession(session.id, text.slice(0, 120), workspace, undefined, platform)
    this._sessionService.ensureMemorySeeded(session)
    this._sessionService.persistMessage(session.id, 'user', text)
    this.notifySessionCreated(session.id)

    const result = await session.run({
      task: text,
      taskId,
      provider,
      registry,
      systemPrompt,
      capabilities,
      projectRoot,
      emit,
      parentSignal
    })
    this._sessionService.persistMessage(session.id, 'assistant', result.text || '(task complete)')
    return result
  }

  private emitNoKey(session: Session, taskId: string, voiceEmit?: (event: AgentEvent) => void): string {
    const message = 'No OpenRouter API key set. Add it in Settings → Provider.'
    const scope = session.scope
    this.emit({ ...scope, type: 'started', taskId, title: message })
    this.emit({ ...scope, type: 'error', taskId, message })
    this.emit({ ...scope, type: 'done', taskId, reason: 'error' })
    voiceEmit?.({ ...scope, type: 'error', taskId, message })
    voiceEmit?.({ ...scope, type: 'done', taskId, reason: 'error' })
    return taskId
  }
}
