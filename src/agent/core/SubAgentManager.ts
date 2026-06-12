// src/agent/core/SubAgentManager.ts
import { EventEmitter } from 'eventemitter3'
import { v4 as uuid } from 'uuid'
import {
  AgentIdentity, SubAgentConfig, SubAgentResult,
  ToolCall, MessageType, AgentMessage,
  TaskAssignPayload, TaskResultPayload, TaskErrorPayload
} from '../types'
import { ToolRegistry } from '../tools/ToolRegistry'
import { MessageBus } from './MessageBus'
import { llmGateway } from '../../llm/LLMGateway'
import type { ChatMessage, ContentBlock, LLMRequest, LLMStreamEvent, ModelInfo } from '../../llm/types'

interface RunningSubAgent {
  config: SubAgentConfig
  identity: AgentIdentity
  abortController: AbortController
  startedAt: number
  stepCount: number
  status: 'running' | 'done' | 'error' | 'cancelled'
}

const MAX_CONCURRENT = 10
const MAX_COMPLETED_CACHE = 100

export class SubAgentManager extends EventEmitter {
  private runningAgents = new Map<string, RunningSubAgent>()
  private completedResults = new Map<string, SubAgentResult>()

  constructor(
    private toolRegistry: ToolRegistry,
    private messageBus: MessageBus,
    // Kept for backward compatibility; subagents now resolve auth via the
    // shared LLMGateway and use whichever provider is configured there.
    anthropicApiKey: string,
  ) {
    super()
    // Reference the legacy param so TS doesn't warn; value is intentionally
    // ignored because the LLMGateway owns credentials.
    void anthropicApiKey
  }

  async spawn(config: SubAgentConfig, taskAssignPayload?: TaskAssignPayload): Promise<SubAgentResult> {
    if (this.runningAgents.size >= MAX_CONCURRENT) {
      return {
        agentId: config.id,
        success: false,
        error: `Too many concurrent subagents (max ${MAX_CONCURRENT}). Wait for one to complete.`,
        filesWritten: [],
        stepCount: 0,
        durationMs: 0,
      }
    }

    const identity: AgentIdentity = {
      id: config.id,
      name: config.name,
      role: config.role,
      model: config.model,
      capabilities: config.allowedTools,
      parentId: config.parentId,
      createdAt: Date.now(),
    }

    const abortController = new AbortController()
    const running: RunningSubAgent = {
      config,
      identity,
      abortController,
      startedAt: Date.now(),
      stepCount: 0,
      status: 'running',
    }

    this.runningAgents.set(config.id, running)
    this.emit('spawned', identity)

    // Subscribe BEFORE publishing the task_assign message. Otherwise the
    // message is published to no one (publish only iterates current
    // subscribers) and the subagent sits idle for the 10s timeout before
    // falling back to a generic prompt that has lost the actual task. The
    // same subscription also handles the 'cancel' message path for the
    // lifetime of the subagent.
    let resolveTaskAssign: ((msg: AgentMessage) => void) | null = null
    const taskAssignPromise = new Promise<AgentMessage | null>((resolve) => {
      resolveTaskAssign = resolve
    })
    const unsubAll = this.messageBus.subscribe(config.id, (msg) => {
      if (msg.type === 'task_assign' && msg.toAgentId === config.id && resolveTaskAssign) {
        const cb = resolveTaskAssign
        resolveTaskAssign = null
        cb(msg)
      } else if (msg.type === 'cancel') {
        this.cancel(config.id)
      }
    })

    if (taskAssignPayload) {
      this.messageBus.send(
        config.parentId,
        config.id,
        'task_assign',
        taskAssignPayload,
        config.conversationId,
      )
    }

    try {
      const result = await this.runSubAgent(config, running, abortController.signal, taskAssignPromise)
      running.status = result.success ? 'done' : 'error'
      this.completedResults.set(config.id, result)
      this.trimCompletedCache()

      const messageType: MessageType = result.success ? 'task_result' : 'task_error'
      const payload: TaskResultPayload | TaskErrorPayload = result.success
        ? {
            result: result.result ?? '',
            filesWritten: result.filesWritten,
            toolCallCount: result.stepCount,
            durationMs: result.durationMs,
          }
        : {
            error: result.error ?? 'Unknown error',
            step: result.stepCount,
            recoverable: false,
          }

      this.messageBus.send(config.id, config.parentId, messageType, payload, config.conversationId)
      this.emit('completed', { agentId: config.id, result })
      return result
    } catch (err: any) {
      running.status = 'error'
      const result: SubAgentResult = {
        agentId: config.id,
        success: false,
        error: err?.message ?? String(err),
        filesWritten: [],
        stepCount: running.stepCount,
        durationMs: Date.now() - running.startedAt,
      }
      this.completedResults.set(config.id, result)
      this.trimCompletedCache()
      this.messageBus.send(config.id, config.parentId, 'task_error', {
        error: result.error ?? 'Unknown error',
        step: running.stepCount,
        recoverable: false,
      } as TaskErrorPayload, config.conversationId)
      this.emit('error', { agentId: config.id, error: err })
      return result
    } finally {
      this.runningAgents.delete(config.id)
      unsubAll()
    }
  }

  private trimCompletedCache(): void {
    while (this.completedResults.size > MAX_COMPLETED_CACHE) {
      const firstKey = this.completedResults.keys().next().value
      if (firstKey) this.completedResults.delete(firstKey)
      else break
    }
  }

  private async runSubAgent(
    config: SubAgentConfig,
    running: RunningSubAgent,
    signal: AbortSignal,
    taskAssignPromise: Promise<AgentMessage | null>,
  ): Promise<SubAgentResult> {
    const startedAt = Date.now()
    const filesWritten: string[] = []

    // Resolve the model through the gateway so any configured provider works
    // (Anthropic, OpenAI, OpenRouter, custom). Falls back to a known Anthropic
    // model only if the requested model id cannot be resolved.
    const model: ModelInfo = await this.resolveModel(config)

    const allowedTools = this.toolRegistry.getDefinitionsByNames(config.allowedTools)
    const toolDefs = allowedTools.map((def) => ({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema as any,
    }))

    const systemPrompt = this.buildSubAgentSystemPrompt(config)

    const initialMessage = await this.resolveInitialMessage(config, taskAssignPromise, 10_000)

    const messages: ChatMessage[] = [
      {
        id: uuid(),
        role: 'user',
        content: [{ type: 'text', text: initialMessage }],
        rawText: initialMessage,
        timestamp: Date.now(),
      },
    ]

    for (let step = 0; step < config.maxSteps; step++) {
      if (signal.aborted) {
        return {
          agentId: config.id,
          success: false,
          error: 'Cancelled by parent',
          filesWritten,
          stepCount: step,
          durationMs: Date.now() - startedAt,
        }
      }

      running.stepCount = step
      this.emit('step', { agentId: config.id, step })
      this.messageBus.send(config.id, config.parentId, 'status_update',
        { status: 'thinking', step }, config.conversationId)

      const toolUses = new Map<string, { id: string; name: string; input: string }>()
      let finalText = ''
      let finalThinking = ''
      let stopReason: string = 'end_turn'
      let outputTokens = 0

      const request: LLMRequest = {
        model,
        messages,
        systemPrompt,
        tools: toolDefs,
        thinkingLevel: 'none',
        maxOutputTokens: model.capabilities.maxOutputTokens,
        stream: true,
      }

      try {
        await llmGateway.chat(request, (event: LLMStreamEvent) => {
          if (event.type === 'text_delta' && event.delta) {
            finalText += event.delta
          } else if (event.type === 'thinking_delta' && event.delta) {
            finalThinking += event.delta
          } else if (event.type === 'tool_use_start' && event.toolId) {
            toolUses.set(event.toolId, { id: event.toolId, name: event.toolName ?? '', input: '' })
          } else if (event.type === 'tool_use_delta' && event.toolId) {
            const existing = toolUses.get(event.toolId)
            if (existing) {
              existing.input += event.toolInputDelta ?? ''
              if (event.toolName) existing.name = event.toolName
            } else {
              toolUses.set(event.toolId, { id: event.toolId, name: event.toolName ?? '', input: event.toolInputDelta ?? '' })
            }
          } else if (event.type === 'message_end') {
            stopReason = event.stopReason ?? 'end_turn'
            outputTokens = event.usage?.outputTokens ?? 0
          }
        })
      } catch (err: any) {
        return {
          agentId: config.id,
          success: false,
          error: `API error at step ${step}: ${err?.message ?? String(err)}`,
          filesWritten,
          stepCount: step,
          durationMs: Date.now() - startedAt,
        }
      }

      // Persist assistant turn to the local message log so the next iteration
      // has full context. Providers vary in their content block shape, so we
      // normalize to the canonical ChatMessage format.
      const assistantBlocks: ContentBlock[] = []
      if (finalThinking) assistantBlocks.push({ type: 'thinking', text: finalThinking })
      if (finalText) assistantBlocks.push({ type: 'text', text: finalText })
      for (const [, tu] of toolUses) {
        let parsed: Record<string, unknown> = {}
        if (tu.input) {
          try { parsed = JSON.parse(tu.input) } catch { /* keep empty */ }
        }
        assistantBlocks.push({ type: 'tool_use', toolId: tu.id, toolName: tu.name, toolInput: parsed })
      }
      if (assistantBlocks.length > 0) {
        messages.push({
          id: uuid(),
          role: 'assistant',
          content: assistantBlocks,
          rawText: finalText,
          timestamp: Date.now(),
          tokenCount: outputTokens,
        })
      }

      if (stopReason === 'end_turn' || toolUses.size === 0) {
        return {
          agentId: config.id,
          success: true,
          result: finalText || finalThinking,
          filesWritten,
          stepCount: step + 1,
          durationMs: Date.now() - startedAt,
        }
      }

      if (stopReason === 'max_tokens' || stopReason === 'length') {
        return {
          agentId: config.id,
          success: false,
          error: `Subagent hit max tokens at step ${step}`,
          filesWritten,
          stepCount: step,
          durationMs: Date.now() - startedAt,
        }
      }

      const toolResultBlocks: ContentBlock[] = []

      for (const [toolId, tu] of toolUses) {
        let parsedInput: Record<string, unknown> = {}
        try { parsedInput = JSON.parse(tu.input) } catch { /* empty */ }

        const toolCall: ToolCall = {
          id: toolId,
          toolName: tu.name,
          input: parsedInput,
          agentId: config.id,
          conversationId: config.conversationId,
          timestamp: Date.now(),
        }

        this.messageBus.send(config.id, config.parentId, 'status_update',
          { status: 'tool_calling', toolName: tu.name, toolInput: parsedInput },
          config.conversationId,
        )

        const toolResult = await this.toolRegistry.execute(toolCall, {
          projectRoot: config.projectRoot,
        })

        if (tu.name === 'write_file' && toolResult.success) {
          const writtenPath = (parsedInput as any).path as string
          if (writtenPath && !filesWritten.includes(writtenPath)) {
            filesWritten.push(writtenPath)
          }
        }

        this.messageBus.send(config.id, config.parentId, 'status_update',
          { status: 'tool_result', toolName: tu.name, success: toolResult.success },
          config.conversationId,
        )

        toolResultBlocks.push({
          type: 'tool_result',
          toolResultId: toolId,
          toolResultContent: toolResult.success ? toolResult.output : `ERROR: ${toolResult.error}`,
          toolResultIsError: !toolResult.success,
        })
      }

      messages.push({
        id: uuid(),
        role: 'user',
        content: toolResultBlocks,
        rawText: '',
        timestamp: Date.now(),
      })
    }

    return {
      agentId: config.id,
      success: false,
      error: `Reached maximum steps (${config.maxSteps}) without completing task`,
      filesWritten,
      stepCount: config.maxSteps,
      durationMs: Date.now() - startedAt,
    }
  }

  /**
   * Resolve a model definition for the subagent. Tries the gateway first; if
   * the model id can't be found in any registered provider, falls back to the
   * first Anthropic model so the agent has at least a working baseline.
   */
  private async resolveModel(config: SubAgentConfig): Promise<ModelInfo> {
    try {
      const groups = await llmGateway.getAllModels()
      for (const g of groups) {
        const m = g.models.find((mm) => mm.id === config.model)
        if (m) return m
      }
    } catch { /* fall through */ }
    try {
      const { ANTHROPIC_MODELS } = await import('../../llm/providers/AnthropicProvider')
      return ANTHROPIC_MODELS[0]
    } catch {
      // Last-resort synthetic model so the type is satisfied
      return {
        id: config.model,
        name: config.model,
        provider: 'anthropic',
        capabilities: {
          supportsThinking: false,
          supportsTools: true,
          supportsVision: false,
          supportsStreaming: true,
          maxContextTokens: 200_000,
          maxOutputTokens: 8_096,
        },
      }
    }
  }

  cancel(agentId: string): void {
    const running = this.runningAgents.get(agentId)
    if (running) {
      running.abortController.abort()
      running.status = 'cancelled'
      this.messageBus.send(agentId, running.config.parentId, 'status_update',
        { status: 'cancelled' }, running.config.conversationId)
    }
  }

  cancelAll(): void {
    for (const agentId of Array.from(this.runningAgents.keys())) {
      this.cancel(agentId)
    }
  }

  getRunningAgents(): AgentIdentity[] {
    return Array.from(this.runningAgents.values()).map((r) => r.identity)
  }

  getResult(agentId: string): SubAgentResult | undefined {
    return this.completedResults.get(agentId)
  }

  private buildSubAgentSystemPrompt(config: SubAgentConfig): string {
    const roleDesc = config.specialization
      ? `You are a specialized AI coding agent focused on: ${config.specialization}.`
      : `You are an AI coding agent worker.`

    return `${roleDesc}
Your agent ID is: ${config.id}
Your name is: ${config.name}
You were spawned by agent: ${config.parentId}

You have access to these tools: ${config.allowedTools.join(', ')}
Maximum steps you can take: ${config.maxSteps}

Rules:
- Focus ONLY on the task you were assigned
- Use tools to do real work — read files before writing, run tests to verify
- When done, output a clear summary of what you accomplished
- If you cannot complete the task, explain exactly why and what you tried
- Never exceed your tool permissions
- Keep responses concise`
  }

  private async resolveInitialMessage(
    config: SubAgentConfig,
    taskAssignPromise: Promise<AgentMessage | null>,
    timeoutMs: number,
  ): Promise<string> {
    const msg = await Promise.race<AgentMessage | null>([
      taskAssignPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ])
    if (msg) {
      const payload = msg.payload as TaskAssignPayload
      return `${payload.task}\n\nContext:\n${payload.context}`
    }
    return config.specialization
      ? `You are a ${config.specialization} specialist. Execute the assigned task based on your specialization.`
      : 'Execute the assigned task.'
  }
}
