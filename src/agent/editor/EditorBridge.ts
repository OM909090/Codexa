// src/agent/editor/EditorBridge.ts
// Connects the agent system to the Electron main process via IPC

import { ipcMain, BrowserWindow } from 'electron'
import { v4 as uuid } from 'uuid'
import {
  AGENT_IPC, EditorContext, OrchestratorConfig,
  AgentUIEventType,
} from '../types'
import { DEFAULT_MODEL } from '../constants'
import type { ModelInfo } from '../../llm/types'
import { toolRegistry } from '../tools/ToolRegistryInstance'
import { registerBuiltinTools } from '../tools/BuiltinTools'
import { SubAgentManager } from '../core/SubAgentManager'
import { MessageBus } from '../core/MessageBus'
import { Orchestrator } from '../core/Orchestrator'
import { MCPRegistry } from '../mcp/MCPRegistry'
import { MCPMarketplace } from '../mcp/MCPMarketplace'
import { LongTermMemory } from '../memory/LongTermMemory'
import { browserStream, desktopStream } from '../streaming/StreamServer'
import { TodoManager, todoManager } from '../planning/TodoManager'
import { planRunner } from '../planning/PlanRunner'
import type { SessionManager } from '../../session/SessionManager'
import { AGENT_DATA_DIR } from '../../utils/constants'

export class EditorBridge {
  private messageBus: MessageBus
  private subAgentManager: SubAgentManager
  private mcpRegistry: MCPRegistry
  private marketplace: MCPMarketplace
  private memory: LongTermMemory
  private orchestrators = new Map<string, Orchestrator>()
  private mainWindow: BrowserWindow
  private sessionManager: SessionManager | null
  private todoMgr: TodoManager
  private mcpListeners: Array<[string, (...args: any[]) => void]> = []

  constructor(
    mainWindow: BrowserWindow,
    private anthropicApiKey: string,
    sessionManager?: SessionManager,
    todoMgr?: TodoManager,
  ) {
    this.mainWindow = mainWindow
    this.sessionManager = sessionManager ?? null
    this.todoMgr = todoMgr ?? todoManager

    this.messageBus = new MessageBus()
    this.subAgentManager = new SubAgentManager(toolRegistry, this.messageBus, anthropicApiKey)
    this.mcpRegistry = new MCPRegistry(toolRegistry, AGENT_DATA_DIR)
    this.marketplace = new MCPMarketplace(this.mcpRegistry)
    this.memory = new LongTermMemory(AGENT_DATA_DIR)

    this.registerIPC()
    this.registerAnswerRouting()
    this.mcpRegistry.autoConnect()
      .then(({ connected, errors }) => {
        if (errors.length > 0) {
          this.sendToRenderer('agent:mcp_auto_connect_errors', { errors })
        }
        if (connected.length > 0) {
          this.sendToRenderer('agent:mcp_connected_batch', { serverIds: connected })
        }
      })
      .catch((err) => console.error('MCP autoConnect failed:', err))

    // Track subscribers so dispose() can cleanly release them and avoid
    // leaking handlers across window rebuilds (e.g. dev hot-reload).
    // eventemitter3's `on` returns the emitter, not an unsubscribe fn, so
    // we keep the listener references and call `off` explicitly.
    const onConnected = ({ serverId, tools }: { serverId: string; tools: unknown[] }) => {
      this.sendToRenderer('agent:mcp_connected', { serverId, toolCount: (tools as any[]).length })
    }
    const onDisconnected = (serverId: string) => {
      this.sendToRenderer('agent:mcp_disconnected', { serverId })
    }
    this.mcpRegistry.on('connected', onConnected)
    this.mcpRegistry.on('disconnected', onDisconnected)
    this.mcpListeners.push(['connected', onConnected], ['disconnected', onDisconnected])
  }

  private registerIPC(): void {
    ipcMain.handle(AGENT_IPC.RUN_TASK, async (_, {
      task, editorContext, projectRoot, modelOverride, sessionId, workingMode,
    }: {
      task: string
      editorContext: EditorContext
      projectRoot: string
      modelOverride?: ModelInfo
      sessionId?: string
      workingMode?: 'chat' | 'plan' | 'agent' | 'autopilot'
    }) => {
      try {
        const orchestrator = this.getOrCreateOrchestrator(projectRoot, modelOverride, sessionId)
        const result = await orchestrator.runTask(task, editorContext, sessionId, workingMode ?? 'agent')
        return { success: true, data: result }
      } catch (err: any) {
        return { success: false, error: err?.message ?? String(err) }
      }
    })

    ipcMain.handle(AGENT_IPC.CANCEL_TASK, (_, { taskId }: { taskId: string }) => {
      for (const orchestrator of this.orchestrators.values()) {
        orchestrator.cancel(taskId)
      }
      return { success: true }
    })

    ipcMain.handle(AGENT_IPC.GET_STATUS, () => {
      const tasks = Array.from(this.orchestrators.values())
        .flatMap((o) => o.getRunningTasks())
      const subAgents = this.subAgentManager.getRunningAgents()
      const mcpServers = this.mcpRegistry.getConnectedServers()
      return { success: true, data: { tasks, subAgents, mcpServers } }
    })

    ipcMain.handle(AGENT_IPC.MCP_LIST, async () => {
      try {
        const connected = this.mcpRegistry.getConnectedServers()
        const saved = this.mcpRegistry.getSavedServers()
        return { success: true, data: { connected, saved } }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    ipcMain.handle(AGENT_IPC.MCP_DISCOVER, async (_, { query }: { query?: string }) => {
      try {
        const listings = query
          ? await this.marketplace.search(query)
          : await this.marketplace.discover()
        return { success: true, data: listings }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    ipcMain.handle(AGENT_IPC.MCP_INSTALL, async (_, { serverId, envVars }: { serverId: string; envVars?: Record<string, string> }) => {
      try {
        const progressHandler = ({ message }: { message: string }) => {
          this.sendToRenderer('agent:mcp_install_progress', { serverId, message })
        }
        this.marketplace.on('install_progress', progressHandler)
        try {
          const { config, toolCount } = await this.marketplace.installAndConnect(serverId, envVars)
          this.mcpRegistry.setAutoConnect(config.id, true)
          return { success: true, data: { config, toolCount } }
        } finally {
          this.marketplace.off('install_progress', progressHandler)
        }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    ipcMain.handle(AGENT_IPC.MCP_UNINSTALL, async (_, { serverId }: { serverId: string }) => {
      try {
        await this.mcpRegistry.deleteServer(serverId)
        return { success: true }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    ipcMain.handle(AGENT_IPC.MCP_RECONNECT, async (_, { serverId }: { serverId: string }) => {
      try {
        const saved = this.mcpRegistry.getSavedServers()
        const config = saved.find((s) => s.id === serverId)
        if (!config) return { success: false, error: 'Server not found' }
        await this.mcpRegistry.disconnect(serverId)
        const tools = await this.mcpRegistry.connect(config)
        return { success: true, data: { toolCount: tools.length } }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    ipcMain.handle(AGENT_IPC.PLAN_CREATE, async (_, { task, model, thinkingLevel, sessionId }: { task: string; model: any; thinkingLevel: any; sessionId?: string }) => {
      try {
        const plan = await planRunner.createPlan(task, model, thinkingLevel, sessionId)
        return { success: true, data: plan }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })
    ipcMain.handle(AGENT_IPC.PLAN_GET, async (_, { planId }: { planId: string }) => {
      const plan = planRunner.getPlan(planId)
      return { success: !!plan, data: plan }
    })
    ipcMain.handle(AGENT_IPC.PLAN_LIST, async () => {
      return { success: true, data: planRunner.listPlans() }
    })
    ipcMain.handle(AGENT_IPC.PLAN_EXECUTE_STEP, async (_, { planId, stepId, editorContext, projectContext }: { planId: string; stepId: string; editorContext: EditorContext; projectContext?: string }) => {
      try {
        const orchestrator = this.getOrCreateOrchestrator(editorContext.projectRoot, undefined, planRunner.getPlan(planId)?.conversationId)
        const result = await planRunner.executeStep(planId, stepId, orchestrator, editorContext, projectContext ?? '')
        return { success: true, data: { result, plan: planRunner.getPlan(planId) } }
      } catch (err: any) {
        return { success: false, error: err.message }
      }
    })

    ipcMain.handle(AGENT_IPC.TODO_LIST_GET, async (_, { conversationId }: { conversationId: string }) => {
      const list = this.todoMgr.get(conversationId) ?? null
      const progress = this.todoMgr.getProgress(conversationId)
      return { success: true, data: { list, progress } }
    })
    ipcMain.handle(AGENT_IPC.TODO_LIST_CLEAR, async (_, { conversationId }: { conversationId: string }) => {
      this.todoMgr.clear(conversationId)
      return { success: true }
    })
  }

  getStatus(): { tasks: any[]; subAgents: any[]; mcpServers: any[] } {
    return {
      tasks: Array.from(this.orchestrators.values()).flatMap((o) => o.getRunningTasks()),
      subAgents: this.subAgentManager.getRunningAgents(),
      mcpServers: this.mcpRegistry.getConnectedServers(),
    }
  }

  /**
   * Get-or-create a per-(project, model, session) orchestrator.
   * The cache key is per session so different conversations don't share state.
   * If the same key is requested again, we return the existing orchestrator
   * (preserving its history) instead of recreating.
   */
  private getOrCreateOrchestrator(
    projectRoot: string,
    modelOverride?: ModelInfo,
    sessionId?: string,
  ): Orchestrator {
    const cacheKey = `${projectRoot}::${modelOverride?.id ?? 'default'}::${sessionId ?? ''}`

    const existing = this.orchestrators.get(cacheKey)
    if (existing) return existing

    registerBuiltinTools(toolRegistry, projectRoot)

    let selectedModel: ModelInfo | undefined = modelOverride
    if (!selectedModel && this.sessionManager && sessionId) {
      selectedModel = this.sessionManager.getSession(sessionId)?.model
    }
    if (!selectedModel && this.sessionManager) {
      selectedModel = this.sessionManager.listSessions()[0]?.model
    }
    if (!selectedModel) selectedModel = { ...DEFAULT_MODEL } as ModelInfo

    const config: OrchestratorConfig = {
      agentId: uuid(),
      model: selectedModel.id,
      anthropicApiKey: this.anthropicApiKey,
      projectRoot,
      maxSteps: 30,
      maxSubAgents: 5,
      stepTimeoutMs: 30_000,
      taskTimeoutMs: 300_000,
      confirmationMode: 'auto',
    }

    const orchestrator = new Orchestrator(
      config, toolRegistry, this.subAgentManager,
      this.messageBus, this.mcpRegistry, this.marketplace, this.sessionManager, this.todoMgr,
      this.memory,
    )

    orchestrator.on('ui_event', (event) => {
      this.sendToRenderer(AGENT_IPC.UI_EVENT, event)
      this.handleUIEvent(event)
    })

    this.orchestrators.set(cacheKey, orchestrator)
    return orchestrator
  }

  private handleUIEvent(event: any): void {
    const t: AgentUIEventType = event.type
    const data = event.data as any

    if (t === 'agent_tool_call') {
      const toolName = (data?.toolName ?? '').toLowerCase()
      const isBrowserTool =
        toolName.includes('screenshot') ||
        toolName.includes('browser') ||
        toolName.includes('click') ||
        toolName.includes('navigate') ||
        toolName.includes('puppeteer')
      if (isBrowserTool) {
        browserStream.push({ type: 'action', data: JSON.stringify({ tool: data.toolName, input: data.toolInput }) })
      }
    } else if (t === 'agent_message' && data?.text) {
      browserStream.push({ type: 'thought', data: data.text })
      desktopStream.push({ type: 'thought', data: data.text })
    } else if (t === 'agent_tool_result' && data?.toolName === 'write_file' && data?.success) {
      const pathMatch = data.output?.match(/to (.+?) \(/)
      const filePath = pathMatch?.[1]
      if (filePath) {
        this.sendToRenderer(AGENT_IPC.FILE_CHANGED, { path: filePath, conversationId: event.conversationId })
      }
    }
  }

  private sendToRenderer(channel: string, data: unknown): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, data)
    }
  }

  setApiKey(apiKey: string): void {
    this.anthropicApiKey = apiKey
    for (const orch of this.orchestrators.values()) {
      orch.cancelAll()
      orch.dispose()
    }
    this.orchestrators.clear()
    this.subAgentManager = new SubAgentManager(toolRegistry, this.messageBus, apiKey)
  }

  /**
   * Route renderer-side question answers back to the originating orchestrator.
   * The renderer (user clicking an option) calls
   * `window.agentAPI.answerQuestion(requestId, answer)` which sends
   * `agent:question_answered` to the main process. The main process's
   * own handler resolves `agent:ask_question` IPC promises; we ALSO emit
   * the orchestrator's `question_answered` event here so that
   * Orchestrator.askUserQuestion can resolve. Without this, the agent loop
   * would hang forever waiting for an event that nobody emits.
   */
  private registerAnswerRouting(): void {
    ipcMain.on(AGENT_IPC.QUESTION_ANSWERED, (_event, payload: { requestId?: string; answer: string }) => {
      const answer = payload?.answer ?? ''
      for (const orchestrator of this.orchestrators.values()) {
        orchestrator.emit('question_answered', answer)
      }
    })
  }

  dispose(): void {
    for (const orchestrator of this.orchestrators.values()) {
      orchestrator.cancelAll()
      orchestrator.dispose()
    }
    this.orchestrators.clear()
    for (const [event, listener] of this.mcpListeners) {
      this.mcpRegistry.off(event, listener)
    }
    this.mcpListeners = []
    this.mcpRegistry.close()
    this.memory.close()
    this.todoMgr.close()

    for (const channel of Object.values(AGENT_IPC)) {
      try { ipcMain.removeHandler(channel) } catch { /* ignore */ }
    }
  }
}
