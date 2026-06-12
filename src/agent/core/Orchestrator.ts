// src/agent/core/Orchestrator.ts
import { EventEmitter } from 'eventemitter3'
import { v4 as uuid } from 'uuid'
import {
  OrchestratorConfig, OrchestrationTask, OrchestrationStep,
  SubAgentConfig, AgentUIEvent, EditorContext, TaskAssignPayload, SubAgentResult,
  AgentUIEventType, TodoItem,
} from '../types'
import { DEFAULT_MODEL } from '../constants'
import { ToolRegistry } from '../tools/ToolRegistry'
import { SubAgentManager } from './SubAgentManager'
import { MessageBus } from './MessageBus'
import { MCPRegistry } from '../mcp/MCPRegistry'
import { MCPMarketplace } from '../mcp/MCPMarketplace'
import { llmGateway } from '../../llm/LLMGateway'
import type { SessionManager } from '../../session/SessionManager'
import type { ChatMessage, ContentBlock, LLMRequest, LLMToolDefinition, LLMStreamEvent, ModelInfo } from '../../llm/types'
import { TodoManager, todoManager } from '../planning/TodoManager'
import type { LongTermMemory } from '../memory/LongTermMemory'
import { filterToolsForMode } from '../tools/toolScope'

const SPECIALIST_ROLES: Record<string, {
  name: string
  tools: string[]
  systemHint: string
}> = {
  debugger: { name: 'Debugger', tools: ['read_file', 'search_codebase', 'run_command'], systemHint: 'You are a debugging specialist. Identify errors, trace execution, find root causes.' },
  test_writer: { name: 'TestWriter', tools: ['read_file', 'write_file', 'run_command'], systemHint: 'You are a test writing specialist. Write comprehensive, passing test cases.' },
  documenter: { name: 'Documenter', tools: ['read_file', 'write_file', 'search_codebase'], systemHint: 'You are a documentation specialist. Write clear, accurate technical documentation.' },
  refactorer: { name: 'Refactorer', tools: ['read_file', 'write_file', 'search_codebase'], systemHint: 'You are a code refactoring specialist. Improve code quality without changing behavior.' },
  researcher: { name: 'Researcher', tools: ['fetch_url', 'search_codebase', 'read_file'], systemHint: 'You are a research specialist. Find information and synthesize it clearly.' },
}

const TOOL_NAMES = {
  todo_write: 'todo_write',
  todo_read: 'todo_read',
  plan_create: 'plan_create',
} as const

const BIG_TASK_CHAR_THRESHOLD = 280
const BIG_TASK_KEYWORDS = ['refactor', 'implement', 'build', 'migrate', 'add feature', 'fix all', 'rewrite', 'create a', 'set up', 'integrate', 'multi-step']

export class Orchestrator extends EventEmitter {
  private tasks = new Map<string, OrchestrationTask>()
  private abortControllers = new Map<string, AbortController>()
  private unsubscribes: (() => void)[] = []
  private todoMgr: TodoManager

  constructor(
    private config: OrchestratorConfig,
    private toolRegistry: ToolRegistry,
    private subAgentManager: SubAgentManager,
    private messageBus: MessageBus,
    private mcpRegistry: MCPRegistry,
    private marketplace: MCPMarketplace,
    private sessionManager: SessionManager | null = null,
    todoMgr?: TodoManager,
    private longTermMemory: LongTermMemory | null = null,
  ) {
    super()
    this.todoMgr = todoMgr ?? todoManager

    const u = this.messageBus.subscribe(config.agentId, (msg) => {
      this.emit('subagent_message', msg)
    })
    this.unsubscribes.push(u)
  }

  async runTask(
    description: string,
    editorContext: EditorContext,
    sessionId?: string,
    workingMode: 'chat' | 'plan' | 'agent' | 'autopilot' = 'agent',
  ): Promise<OrchestrationTask> {
    const taskId = uuid()
    const conversationId = sessionId ?? uuid()
    const abort = new AbortController()
    this.abortControllers.set(taskId, abort)

    const task: OrchestrationTask = {
      id: taskId,
      description,
      projectRoot: editorContext.projectRoot,
      conversationId,
      status: 'thinking',
      steps: [],
      subAgentIds: [],
      startedAt: Date.now(),
      workingMode,
    }
    this.tasks.set(taskId, task)
    this.emitUIEvent('agent_started', task.conversationId, { task: description, taskId })

    try {
      await this.execute(task, editorContext, abort.signal)
      if (task.status !== 'cancelled' && task.status !== 'error') {
        task.status = 'done'
      }
      task.completedAt = Date.now()
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        task.status = 'cancelled'
        this.emitUIEvent('agent_cancelled', task.conversationId, {})
      } else {
        task.status = 'error'
        task.error = err?.message ?? String(err)
        this.emitUIEvent('agent_error', task.conversationId, { error: task.error })
      }
      task.completedAt = Date.now()
    } finally {
      this.abortControllers.delete(taskId)
      this.emitUIEvent('agent_done', task.conversationId, {
        status: task.status,
        result: task.result,
        stepCount: task.steps.length,
        durationMs: task.completedAt! - task.startedAt,
      })
      this.tasks.delete(taskId)
    }

    return task
  }

  private async execute(
    task: OrchestrationTask,
    editorContext: EditorContext,
    signal: AbortSignal,
  ): Promise<void> {
    const systemPrompt = this.buildSystemPrompt(task, editorContext)
    const session = this.sessionManager?.getSession(task.conversationId)

    // Auto-trigger planning for large/structured tasks
    if (this.shouldAutoPlan(task.description)) {
      try {
        const plan = await (await import('../planning/PlanRunner')).planRunner.createPlan(
          task.description,
          session?.model ?? { ...DEFAULT_MODEL, id: this.config.model, name: this.config.model } as ModelInfo,
          session?.thinkingLevel ?? 'none',
          task.conversationId,
        )
        task.conversationId = plan.conversationId ?? task.conversationId
        this.addStep(task, 0, 'plan_created', `Auto-plan: ${plan.title}`)
        this.emitUIEvent('plan_created', task.conversationId, { plan })
      } catch (err: any) {
        this.emitUIEvent('agent_message', task.conversationId, { text: `Auto-plan skipped: ${err.message}` })
      }
    }

    const allTools = this.toolRegistry.getDefinitionsForAnthropicAPI().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.input_schema,
    } as LLMToolDefinition))

    // Translate the user's working mode into the actual tool set the model is
    // allowed to call. We also synthesize a small mode note in the system
    // prompt so the model can tailor its behaviour. Both happen here, before
    // the LLMRequest is built, so all downstream code stays mode-agnostic.
    const workingMode = task.workingMode ?? 'agent'
    const allowAllTools = workingMode === 'agent' || workingMode === 'autopilot'
    const readOnlyToolNames = new Set(
      filterToolsForMode(allTools, 'plan').map((t) => t.name),
    )
    const visibleToolDefs = workingMode === 'chat'
      ? []
      : allowAllTools
        ? allTools
        : allTools.filter((t) => readOnlyToolNames.has(t.name))

    const orchestratorTools: LLMToolDefinition[] = [
      ...visibleToolDefs,
      {
        name: TOOL_NAMES.todo_write,
        description: 'Set or replace the todo list for the current task. Use this to track progress on multi-step work. Each item has content, optional status, optional priority. The first item is index 0.',
        inputSchema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              description: 'The full list of todo items',
              items: {
                type: 'object',
                properties: {
                  content: { type: 'string', description: 'What needs to be done' },
                  status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'failed', 'skipped'], description: 'Optional initial status (default pending)' },
                  priority: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Optional priority (default medium)' },
                },
                required: ['content'],
              },
            },
          },
          required: ['items'],
        },
      },
      {
        name: TOOL_NAMES.todo_read,
        description: 'Read the current todo list and progress (done/total).',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
      {
        name: TOOL_NAMES.plan_create,
        description: 'Generate a structured plan for a complex task. Use this for non-trivial multi-step work to get user approval before proceeding.',
        inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'A clear description of what to plan for' } }, required: ['task'] },
      },
      {
        name: 'spawn_subagent',
        description: 'Spawn a specialized subagent to handle a subtask. Multiple spawn_subagent calls in one batch run in parallel.',
        inputSchema: {
          type: 'object',
          properties: {
            specialization: { type: 'string', description: `Specialist role. Options: ${Object.keys(SPECIALIST_ROLES).join(', ')}` },
            task: { type: 'string', description: 'Clear, specific task description for the subagent' },
            context: { type: 'string', description: 'Relevant background information and context the subagent needs' },
          },
          required: ['specialization', 'task', 'context'],
        },
      },
      {
        name: 'install_mcp_server',
        description: 'Install and connect a new MCP server from the marketplace when you need a capability you do not currently have.',
        inputSchema: {
          type: 'object',
          properties: {
            serverId: { type: 'string', description: 'MCP server ID from the marketplace' },
            reason: { type: 'string', description: 'Why this MCP server is needed for the current task' },
          },
          required: ['serverId', 'reason'],
        },
      },
      {
        name: 'task_complete',
        description: 'Mark the task as complete. Call this when you have fully accomplished what the user asked.',
        inputSchema: {
          type: 'object',
          properties: {
            summary: { type: 'string', description: 'Clear summary of everything that was accomplished' },
            filesChanged: { type: 'array', description: 'List of file paths that were created or modified', items: { type: 'string' } },
          },
          required: ['summary'],
        },
      },
    ]

    let messages: ChatMessage[] = session ? [...session.messages] : []
    if (messages.length === 0 || messages[messages.length - 1].rawText !== task.description) {
      const userMsg: ChatMessage = {
        id: uuid(),
        role: 'user',
        content: [{ type: 'text', text: task.description }],
        rawText: task.description,
        timestamp: Date.now(),
      }
      messages.push(userMsg)
      if (this.sessionManager) {
        await this.sessionManager.addMessage(task.conversationId, userMsg)
      }
    }

    const model: ModelInfo = session?.model ?? {
      ...DEFAULT_MODEL,
      id: this.config.model,
      name: this.config.model,
    } as ModelInfo

    let lastStopReason: string = ''
    for (let step = 0; step < this.config.maxSteps; step++) {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')

      this.addStep(task, step, 'think', 'Reasoning about next action')

      const request: LLMRequest = {
        model,
        messages,
        systemPrompt,
        tools: orchestratorTools,
        thinkingLevel: session?.thinkingLevel ?? 'none',
        maxOutputTokens: model.capabilities.maxOutputTokens,
        stream: true,
      }

      const fullText: string[] = []
      const fullThinking: string[] = []
      const currentToolUses = new Map<string, { name: string; inputDelta: string }>()
      let stopReason: string = 'end_turn'

      const finalResponseMsg: ChatMessage = {
        id: uuid(),
        role: 'assistant',
        content: [],
        rawText: '',
        timestamp: Date.now(),
        model: model.id,
        thinkingLevel: request.thinkingLevel,
        durationMs: 0,
      }
      this.emitUIEvent('agent_stream_start', task.conversationId, { messageId: finalResponseMsg.id })

      try {
        await llmGateway.chat(request, (event: LLMStreamEvent) => {
          if (event.type === 'text_delta' && event.delta) {
            fullText.push(event.delta)
            this.emitUIEvent('agent_message', task.conversationId, { text: event.delta })
          } else if (event.type === 'thinking_delta' && event.delta) {
            fullThinking.push(event.delta)
            this.emitUIEvent('agent_thinking', task.conversationId, { text: event.delta })
          } else if (event.type === 'tool_use_start' && event.toolId && event.toolName) {
            if (!currentToolUses.has(event.toolId)) {
              currentToolUses.set(event.toolId, { name: event.toolName, inputDelta: '' })
            }
            this.emitUIEvent('agent_tool_call_start', task.conversationId, { toolId: event.toolId, toolName: event.toolName })
          } else if (event.type === 'tool_use_delta' && event.toolId && event.toolInputDelta) {
            if (!currentToolUses.has(event.toolId)) {
              currentToolUses.set(event.toolId, { name: event.toolName ?? '', inputDelta: event.toolInputDelta })
            } else {
              currentToolUses.get(event.toolId)!.inputDelta += event.toolInputDelta
            }
            this.emitUIEvent('agent_tool_call_delta', task.conversationId, { toolId: event.toolId, delta: event.toolInputDelta })
          } else if (event.type === 'message_end') {
            const sr = event.stopReason ?? 'end_turn'
            lastStopReason = sr
            if (sr === 'end_turn') stopReason = 'end_turn'
            else if (sr === 'tool_use' || sr === 'tool_calls') stopReason = 'tool_use'
            else if (sr === 'max_tokens' || sr === 'length') stopReason = 'max_tokens'
            else stopReason = 'other'
          } else if (event.type === 'error') {
            this.emitUIEvent('agent_error', task.conversationId, { error: event.error })
          }
        })
      } catch (err: any) {
        throw new Error(`LLM API error at step ${step}: ${err?.message ?? String(err)}`)
      }

      const finalText = fullText.join('')
      const finalThinking = fullThinking.join('')

      const contentBlocks: ContentBlock[] = []
      if (finalThinking) contentBlocks.push({ type: 'thinking', text: finalThinking })
      if (finalText) contentBlocks.push({ type: 'text', text: finalText })

      const toolUseBlocks: ContentBlock[] = []
      for (const [toolId, tool] of currentToolUses) {
        let input: any = {}
        if (tool.inputDelta) {
          try { input = JSON.parse(tool.inputDelta) } catch { /* keep empty - tool will see invalid input */ }
        }
        toolUseBlocks.push({
          type: 'tool_use',
          toolId,
          toolName: tool.name,
          toolInput: input,
        })
      }

      finalResponseMsg.content = [...contentBlocks, ...toolUseBlocks]
      finalResponseMsg.rawText = finalText

      if (finalResponseMsg.content.length > 0) {
        messages.push(finalResponseMsg)
        if (this.sessionManager) {
          await this.sessionManager.addMessage(task.conversationId, finalResponseMsg)
        }
      }

      if (stopReason === 'max_tokens') {
        // Model ran out of tokens mid-turn. Surface to the user and stop.
        this.emitUIEvent('agent_message', task.conversationId, {
          text: `\n\n[Warning: model hit max_tokens. Incomplete response truncated.]`,
        })
        task.result = (task.result ?? '') + (finalText ? `\n\n${finalText}` : '')
        return
      }

      if (stopReason === 'end_turn' || toolUseBlocks.length === 0) {
        task.result = finalText
        return
      }

      // Group spawn_subagent calls for parallel execution
      const subagentCalls = toolUseBlocks.filter((b) => b.type === 'tool_use' && b.toolName === 'spawn_subagent')
      const nonSubagentCalls = toolUseBlocks.filter((b) => b.type === 'tool_use' && b.toolName !== 'spawn_subagent')

      const subagentResults = await Promise.all(
        subagentCalls.map(async (block) => {
          if (block.type !== 'tool_use') return { block, toolOutput: 'invalid block' }
          const input = block.toolInput as Record<string, unknown>
          return {
            block,
            toolOutput: await this.handleSpawnSubAgent(input, task),
          }
        }),
      )

      const toolResults: ContentBlock[] = []
      let taskCompleteBlock: ContentBlock | null = null

      for (const block of nonSubagentCalls) {
        if (block.type !== 'tool_use') continue
        const input = block.toolInput as Record<string, unknown>
        this.emitUIEvent('agent_tool_call', task.conversationId, { toolId: block.toolId, toolName: block.toolName, toolInput: input })

        let toolOutput = ''
        if (block.toolName === 'task_complete') {
          task.result = (input.summary as string) ?? ''
          this.addStep(task, step, 'complete', task.result)
          this.storeTaskMemory(task)
          toolOutput = 'Task marked as complete.'
          toolResults.push({
            type: 'tool_result',
            toolResultId: block.toolId!,
            toolResultContent: toolOutput,
            toolResultIsError: false,
          })
          taskCompleteBlock = block
          continue
        } else if (block.toolName === 'ask_question') {
          toolOutput = await this.askUserQuestion(task.conversationId, input.question as string, input.options as string[] | undefined)
        } else if (block.toolName === 'install_mcp_server') {
          toolOutput = await this.handleInstallMCP(input, task)
        } else if (block.toolName === TOOL_NAMES.todo_write) {
          toolOutput = await this.handleTodoWrite(input, task)
        } else if (block.toolName === TOOL_NAMES.todo_read) {
          toolOutput = await this.handleTodoRead(task)
        } else if (block.toolName === TOOL_NAMES.plan_create) {
          toolOutput = await this.handlePlanCreate(input, task)
        } else {
          const toolCall = {
            id: block.toolId!,
            toolName: block.toolName!,
            input,
            agentId: this.config.agentId,
            conversationId: task.conversationId,
            timestamp: Date.now(),
          }
          this.addStep(task, step, 'tool_call', `${block.toolName}(${JSON.stringify(input).slice(0, 100)})`, toolCall)
          const result = await this.toolRegistry.execute(toolCall, { projectRoot: task.projectRoot })
          toolOutput = result.success ? result.output : `ERROR: ${result.error}`
          this.emitUIEvent('agent_tool_result', task.conversationId, {
            toolId: block.toolId,
            toolName: block.toolName,
            success: result.success,
            output: toolOutput.slice(0, 500),
            durationMs: result.durationMs,
          })
        }

        toolResults.push({
          type: 'tool_result',
          toolResultId: block.toolId!,
          toolResultContent: toolOutput,
          toolResultIsError: toolOutput.startsWith('ERROR:'),
        })
      }

      // Append subagent results in original order
      for (const r of subagentResults) {
        toolResults.push({
          type: 'tool_result',
          toolResultId: r.block.type === 'tool_use' ? r.block.toolId! : '',
          toolResultContent: r.toolOutput,
          toolResultIsError: r.toolOutput.startsWith('ERROR:'),
        })
      }

      if (toolResults.length > 0) {
        const userToolMsg: ChatMessage = {
          id: uuid(),
          role: 'user',
          content: toolResults,
          rawText: '',
          timestamp: Date.now(),
        }
        messages.push(userToolMsg)
        if (this.sessionManager) {
          await this.sessionManager.addMessage(task.conversationId, userToolMsg)
        }
      }

      if (taskCompleteBlock) return
      if (lastStopReason === 'end_turn' && toolUseBlocks.length === 0) return
    }

    task.result = (task.result ?? '') + `\n\n[Reached maximum steps (${this.config.maxSteps}).]`
  }

  private shouldAutoPlan(description: string): boolean {
    if (!description) return false
    if (description.length > BIG_TASK_CHAR_THRESHOLD) return true
    const lower = description.toLowerCase()
    return BIG_TASK_KEYWORDS.some((k) => lower.includes(k))
  }

  private async handleTodoWrite(input: Record<string, unknown>, task: OrchestrationTask): Promise<string> {
    const items = Array.isArray(input.items) ? input.items : []
    if (items.length === 0) return 'Error: items must be a non-empty array'
    if (items.length > 50) return 'Error: todo list cannot exceed 50 items'
    const list = this.todoMgr.setItems(task.conversationId, items.map((it: any) => ({
      content: String(it.content ?? ''),
      status: (it.status ?? 'pending') as TodoItem['status'],
      priority: (it.priority ?? 'medium') as TodoItem['priority'],
    })))
    this.emitUIEvent('todo_updated', task.conversationId, { list })
    return JSON.stringify({ ok: true, count: list.items.length, items: list.items })
  }

  private async handleTodoRead(task: OrchestrationTask): Promise<string> {
    const list = this.todoMgr.get(task.conversationId)
    if (!list || list.items.length === 0) return 'No todo list for this conversation yet.'
    const progress = this.todoMgr.getProgress(task.conversationId)
    return JSON.stringify({ progress, items: list.items })
  }

  private async handlePlanCreate(input: Record<string, unknown>, task: OrchestrationTask): Promise<string> {
    const subTask = String(input.task ?? '').trim()
    if (!subTask) return 'Error: task is required'
    try {
      const session = this.sessionManager?.getSession(task.conversationId)
      const model = session?.model ?? { ...DEFAULT_MODEL, id: this.config.model, name: this.config.model } as ModelInfo
      const plan = await (await import('../planning/PlanRunner')).planRunner.createPlan(
        subTask, model, session?.thinkingLevel ?? 'none', task.conversationId,
      )
      this.emitUIEvent('plan_created', task.conversationId, { plan })
      return JSON.stringify({ ok: true, planId: plan.id, title: plan.title, stepCount: plan.steps.length, steps: plan.steps })
    } catch (err: any) {
      return `Error creating plan: ${err?.message ?? String(err)}`
    }
  }

  private async handleSpawnSubAgent(
    input: Record<string, unknown>,
    task: OrchestrationTask,
  ): Promise<string> {
    const specialization = input.specialization as string
    const subTask = input.task as string
    const context = input.context as string

    const specialist = SPECIALIST_ROLES[specialization]
    if (!specialist) {
      return `Unknown specialization "${specialization}". Valid options: ${Object.keys(SPECIALIST_ROLES).join(', ')}`
    }

    const subAgentId = uuid()
    const subAgentConfig: SubAgentConfig = {
      id: subAgentId,
      name: `${specialist.name}-${subAgentId.slice(0, 6)}`,
      role: 'specialist',
      specialization,
      model: this.config.model,
      anthropicApiKey: this.config.anthropicApiKey,
      allowedTools: specialist.tools,
      maxSteps: 15,
      timeoutMs: 120_000,
      parentId: this.config.agentId,
      conversationId: task.conversationId,
      projectRoot: task.projectRoot,
    }

    task.subAgentIds.push(subAgentId)
    const nextStepIdx = task.steps.length
    this.addStep(task, nextStepIdx, 'subagent_spawn', `Spawning ${specialist.name} for: ${subTask}`)
    this.emitUIEvent('agent_subagent_spawned', task.conversationId, { subAgentId, name: subAgentConfig.name, task: subTask })

    const payload: TaskAssignPayload = {
      task: `${specialist.systemHint}\n\nTask: ${subTask}\n\nContext:\n${context}`,
      context: context ?? '',
      tools: specialist.tools,
      maxSteps: 15,
      timeoutMs: 120_000,
    }

    const result: SubAgentResult = await this.subAgentManager.spawn(subAgentConfig, payload)

    this.addStep(task, task.steps.length, 'subagent_wait',
      `${specialist.name} ${result.success ? 'completed' : 'failed'}${result.error ? ': ' + result.error : ''}`)
    this.emitUIEvent('agent_subagent_done', task.conversationId, {
      subAgentId, name: subAgentConfig.name, success: result.success, filesWritten: result.filesWritten,
    })

    if (result.success) {
      return `Subagent ${subAgentConfig.name} completed successfully.\n\nResult:\n${result.result}\n\nFiles modified: ${result.filesWritten.join(', ') || 'none'}`
    }
    return `Subagent ${subAgentConfig.name} failed: ${result.error}`
  }

  private async handleInstallMCP(
    input: Record<string, unknown>,
    task: OrchestrationTask,
  ): Promise<string> {
    const serverId = input.serverId as string
    const reason = input.reason as string
    if (!serverId) return 'Error: serverId is required'

    this.emitUIEvent('agent_message', task.conversationId, { text: `Installing MCP server "${serverId}" because: ${reason}` })
    try {
      const { config, toolCount } = await this.marketplace.installAndConnect(serverId)
      const server = this.mcpRegistry.getConnectedServers().find((s) => s.config.id === serverId)
      const toolNames = server?.tools.map((t) => t.name).join(', ') ?? '(unknown)'
      return `Successfully installed and connected MCP server "${config.name}". Added ${toolCount} new tool(s): ${toolNames}`
    } catch (err: any) {
      return `Failed to install MCP server "${serverId}": ${err?.message ?? String(err)}. You can suggest the user install it manually.`
    }
  }

  private askUserQuestion(conversationId: string, question: string, options?: string[]): Promise<string> {
    return new Promise((resolve) => {
      this.emitUIEvent('agent_question', conversationId, { question, options: options || [] })
      const answerHandler = (answer: string) => {
        this.removeListener('question_answered', answerHandler)
        resolve(answer)
      }
      this.on('question_answered', answerHandler)
    })
  }

  cancel(taskId: string): void {
    const abort = this.abortControllers.get(taskId)
    if (abort) {
      abort.abort()
      const task = this.tasks.get(taskId)
      if (task) {
        this.emitUIEvent('agent_cancelled', task.conversationId, { taskId })
      }
      // Only cancel subagents once per outer cancel call. The recursive
      // fallback below (when a conversationId was provided) would otherwise
      // call cancelAll() repeatedly and emit duplicate events.
      this.subAgentManager.cancelAll()
      return
    }
    // Fallback: caller may have provided a conversationId instead of a taskId.
    // Cancel any task running in that conversation so the UI cancel button
    // works even after the UI lost the original taskId.
    let didCancel = false
    for (const [id, task] of this.tasks.entries()) {
      if (task.conversationId === taskId) {
        this.cancel(id)
        didCancel = true
      }
    }
    if (didCancel) this.subAgentManager.cancelAll()
  }

  cancelAll(): void {
    for (const [taskId] of Array.from(this.abortControllers.entries())) {
      this.cancel(taskId)
    }
  }

  dispose(): void {
    this.cancelAll()
    for (const u of this.unsubscribes) u()
    this.unsubscribes = []
  }

  getTask(taskId: string): OrchestrationTask | undefined {
    return this.tasks.get(taskId)
  }

  getAllTasks(): OrchestrationTask[] {
    return Array.from(this.tasks.values())
  }

  getRunningTasks(): OrchestrationTask[] {
    return Array.from(this.tasks.values()).filter(
      (t) => t.status === 'thinking' || t.status === 'tool_calling' || t.status === 'waiting',
    )
  }

  private buildSystemPrompt(task: OrchestrationTask, ctx: EditorContext): string {
    const connectedMCPs = this.mcpRegistry.getConnectedServers()
      .map((s) => `- ${s.config.name} (${s.tools.length} tools):\n${s.tools.map((t) => `    • ${t.name}: ${t.description}`).join('\n')}`)
      .join('\n')

    const mode = task.workingMode ?? 'agent'
    const modeBlock = this.buildModeSystemBlock(mode)

    const toolNames = this.toolRegistry.getAllDefinitions().map((t) => t.name).join(', ')

    const activeFileSection = ctx.activeFilePath
      ? `\n## Active File\nPath: ${ctx.activeFilePath}\nLanguage: ${ctx.activeFileLanguage}\n\`\`\`${ctx.activeFileLanguage}\n${(ctx.activeFileContent ?? '').slice(0, 6000)}\n\`\`\``
      : ''

    const memorySection = this.buildMemorySection(task)

    return `You are Antigravity, an expert autonomous AI coding agent.

## Project
Root: ${task.projectRoot}
Open files: ${ctx.openFilePaths.join(', ') || 'none'}
${activeFileSection}

${modeBlock}
${memorySection}

## Your Capabilities
You have these built-in tools: ${toolNames}

You can:
- Spawn specialist subagents in parallel (multiple spawn_subagent calls in one message run concurrently): ${Object.keys(SPECIALIST_ROLES).join(', ')}
- Track progress with the todo_write tool (use it for any non-trivial task with 3+ steps)
- Generate a structured plan with plan_create when the user wants approval
- Install MCP servers from the marketplace if you need extra capabilities

## Connected MCP Servers
${connectedMCPs || 'None connected yet. Use install_mcp_server if needed.'}

## Rules
- Always read a file before writing it
- Verify your work by reading back what you wrote, or running tests
- Use spawn_subagent for work that requires specialization or can run in parallel (issue multiple spawn_subagent calls in ONE assistant message to parallelize)
- Use todo_write proactively for multi-step work to keep yourself and the user oriented
- Use plan_create for non-trivial tasks to get user approval before doing extensive work
- Use install_mcp_server if a task clearly needs a tool you don't have
- Call task_complete when done
- Be concise in your thoughts but thorough in your actions`
  }

  /**
   * Returns a per-mode block to inject into the system prompt. The block tells
   * the model what scope of tools it has and what to prioritize in this run.
   * The chat tool definitions are filtered in `execute`; this block is the
   * complementary "you should / should not" guidance.
   */
  private buildMemorySection(task: OrchestrationTask): string {
    if (!this.longTermMemory) return ''
    const memories = this.longTermMemory.recall(this.config.agentId, task.description.slice(0, 120), 5)
    if (memories.length === 0) return ''
    const lines = memories.map((m) => `- ${m.content.slice(0, 300)}`).join('\n')
    return `\n## Relevant Past Context\n${lines}\n`
  }

  private storeTaskMemory(task: OrchestrationTask): void {
    if (!this.longTermMemory || !task.result) return
    this.longTermMemory.store({
      agentId: this.config.agentId,
      conversationId: task.conversationId,
      type: 'observation',
      content: `${task.description}\n\nResult: ${task.result.slice(0, 2000)}`,
      tags: ['task_complete', task.projectRoot],
      importance: 7,
      createdAt: Date.now(),
    })
  }

  private buildModeSystemBlock(mode: 'chat' | 'plan' | 'agent' | 'autopilot'): string {
    switch (mode) {
      case 'chat':
        return `## Working Mode: CHAT
This is a plain conversation. Do NOT call any tools. Just answer the user.`
      case 'plan':
        return `## Working Mode: PLAN (READ-ONLY)
The user wants a plan, not execution. You have read-only tools (read_file,
list_directory, search_codebase, fetch_url, ask_question) available. You
must NOT attempt to write, edit, run, or install anything. After you
have inspected enough of the project, return a concrete numbered plan
that the user can approve before any execution begins.`
      case 'agent':
        return `## Working Mode: AGENT (SANDBOXED)
You can read, write, edit, and run shell commands inside the project
root. A sandbox blocks destructive patterns (rm -rf, sudo, mkfs, dd,
curl|sh, etc.) and prevents writes outside the project root. Stay
within those limits and prefer safe, reversible operations.`
      case 'autopilot':
        return `## Working Mode: AUTOPILOT (UNRESTRICTED)
The user has explicitly opted into no-guardrails execution. You can
read, write, edit, and run any command — including risky ones like
rm -rf, sudo, network installs, and writes outside the project root.
Because there is no safety net, double-check destructive operations
and explain what you are about to do before doing it. The user is
responsible for anything you run.`
    }
  }

  private addStep(
    task: OrchestrationTask,
    stepNumber: number,
    type: OrchestrationStep['type'],
    description: string,
    toolCall?: any,
  ): void {
    task.steps.push({ stepNumber, type, description, toolCall, timestamp: Date.now() })
  }

  private emitUIEvent(
    type: AgentUIEventType,
    conversationId: string,
    data: unknown,
  ): void {
    const event: AgentUIEvent = {
      type,
      agentId: this.config.agentId,
      conversationId,
      data,
      timestamp: Date.now(),
    }
    this.emit('ui_event', event)
  }
}
