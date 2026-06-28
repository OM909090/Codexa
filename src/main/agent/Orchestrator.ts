import type { ProviderClient } from '../provider/ProviderClient'
import type { ToolRegistry } from './tools/ToolRegistry'
import type { ToolResult } from './types'
import type { TextBlock, ToolUseBlock, ToolResultBlock, ImageBlock, StopReason, ModelCapabilities } from '../provider/types'
import type { AgentEvent, EventScope } from '@shared/types'
import { ShortTermMemory } from './memory/ShortTermMemory'
import { truncateToolResult } from './utils/truncate'

/**
 * Optional callbacks the Orchestrator fires while running. Sub-agents,
 * pipelines, or tests can override behavior here without touching the
 * core loop. All hooks are no-ops by default.
 */
export interface OrchestratorHooks {
  /** Called once a tool finishes successfully and produced a `diff`. */
  onDiff?(info: { path: string; diff: string; added: number; removed: number; toolId: string }): void
  /** Called when the assistant emits a `propose_plan` tool call. */
  onPlan?(planId: string, steps: string[]): void
  /** Called when the assistant emits a `set_todos` tool call. */
  onTodos?(todos: Array<{ id: string; text: string; status: 'pending' | 'in_progress' | 'done' }>): void
}

/**
 * ReAct loop: stream the assistant message (text first → visible before tools),
 * execute any tool_use blocks, feed tool_result back, repeat until end_turn or
 * the step budget is exhausted. Emits AgentEvents for the UI timeline.
 *
 * TEXT-FIRST: Image blocks are only included in tool_result content sent to
 * the LLM when `capabilities.vision` is true. Images are ALWAYS emitted to
 * the UI via the ChatToolResult event (the `images` field) so the human can
 * see them regardless of model capability.
 */
export class Orchestrator {
  constructor(
    private readonly provider: ProviderClient,
    private readonly registry: ToolRegistry,
    private readonly systemPrompt: string,
    private readonly projectRoot: string,
    private readonly capabilities: ModelCapabilities,
    private readonly maxSteps = 12,
    /**
     * Optional persistent memory. When provided (e.g. by a workspace Session),
     * context accretes across turns. When omitted, a fresh window is used per
     * run (backward-compatible for one-shot sub-agents).
     */
    private readonly memory?: ShortTermMemory,
    /**
     * Optional callbacks the orchestrator fires to surface plan/todo events
     * to the UI. Subclasses (e.g. PipelineRunner) can override behavior here.
     */
    private readonly hooks?: OrchestratorHooks
  ) {}

  async run(
    taskId: string,
    task: string,
    emit: (event: AgentEvent) => void,
    signal: AbortSignal,
    /** Stamped onto every emitted event so panels can filter by workspace. */
    scope: EventScope = { workspace: 'assistant', sessionId: 'ws:assistant' }
  ): Promise<void> {
    // Reuse the session's memory if given so context accretes across turns;
    // each run() is a new user turn appended to the (possibly existing) window.
    const memory = this.memory ?? new ShortTermMemory()
    memory.addUser(task)
    const wireTools = this.capabilities.toolUse ? this.registry.toWireFormat() : []
    let totalIn = 0
    let totalOut = 0

    // V4: Global wall-clock timeout (5 minutes). H-5: single mechanism via
    // AbortSignal.timeout — the redundant Date.now() check is removed.
    const TIMEOUT_MS = 300_000
    const timeoutSignal = AbortSignal.timeout(TIMEOUT_MS)
    const combined = AbortSignal.any ? AbortSignal.any([signal, timeoutSignal]) : signal

    for (let step = 0; step < this.maxSteps; step++) {
      // H-5: map timeout to 'cancelled' — the UI doesn't distinguish.
      if (combined.aborted) return emit({ ...scope, type: 'done', taskId, reason: 'cancelled' as const })

      let assistant: Array<TextBlock | ToolUseBlock> = []
      let stop: StopReason = null

      try {
        for await (const ev of this.provider.streamMessage(
          { system: this.systemPrompt, messages: memory.getMessages(), tools: wireTools },
          signal
        )) {
          if (combined.aborted) {
            return emit({ ...scope, type: 'done', taskId, reason: 'cancelled' as const })
          }
          if (ev.type === 'text_delta') {
            emit({ ...scope, type: 'text_delta', taskId, text: ev.text })
          } else if (ev.type === 'message_stop') {
            assistant = ev.message.content
            stop = ev.message.stop_reason
            totalIn += ev.message.usage.input_tokens
            totalOut += ev.message.usage.output_tokens
          } else if (ev.type === 'error') {
            emit({ ...scope, type: 'error', taskId, message: ev.message })
            return emit({ ...scope, type: 'done', taskId, reason: 'error' })
          }
        }
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e)
        emit({ ...scope, type: 'error', taskId, message: `Provider stream error: ${msg}` })
        return emit({ ...scope, type: 'done', taskId, reason: 'error' })
      }

      memory.addAssistant(assistant)

      if (stop !== 'tool_use') {
        return emit({ ...scope, type: 'done', taskId, reason: 'end_turn', usage: { input: totalIn, output: totalOut } })
      }

      // Execute tool_use blocks. Independent tool calls in a single assistant
      // turn run concurrently (e.g. the controller delegating to several
      // workspaces at once); results are reassembled in original order.
      const toolUses = assistant.filter((b): b is ToolUseBlock => b.type === 'tool_use')
      for (const block of toolUses) {
        emit({ ...scope, type: 'tool_call', taskId, toolId: block.id, name: block.name, input: block.input })
      }

      const toolResultsPromise: Array<Promise<{ block: ToolUseBlock; result: ToolResult }>> = []
    for (const block of toolUses) {
      const tool = this.registry.get(block.name)
      if (!tool) {
        toolResultsPromise.push(Promise.resolve({ block, result: { text: `Unknown tool: ${block.name}`, isError: true } }))
      } else {
        toolResultsPromise.push(
          this.registry
            .execute(block.name, block.input, { signal, projectRoot: this.projectRoot, taskId, toolId: block.id, scope })
            .then((result: ToolResult) => ({ block, result }))
        )
      }
    }
    const results = await Promise.allSettled(toolResultsPromise)

      const toolResults: ToolResultBlock[] = []
      for (const entry of results) {
        if (entry.status === 'fulfilled') {
          const { block, result } = entry.value
          const MAX_TOOL_RESULT_CHARS = 50_000
          let truncatedText = truncateToolResult(result.text, this.capabilities.maxContextTokens)
          if (truncatedText.length > MAX_TOOL_RESULT_CHARS) {
            truncatedText = truncatedText.slice(0, MAX_TOOL_RESULT_CHARS) + '\n...(truncated)'
          }
          emit({
            ...scope,
            type: 'tool_result',
            taskId,
            toolId: block.id,
            name: block.name,
            result: truncatedText,
            isError: !!result.isError,
            images: result.images
          })
          if (result.diff && !result.isError) {
            emit({
              ...scope,
              type: 'diff',
              taskId,
              toolId: block.id,
              path: result.diff.path,
              diff: result.diff.diff,
              added: result.diff.added,
              removed: result.diff.removed
            })
            this.hooks?.onDiff?.({
              path: result.diff.path,
              diff: result.diff.diff,
              added: result.diff.added,
              removed: result.diff.removed,
              toolId: block.id
            })
          }
          // H-2/H-3: wrap JSON.parse in try/catch so a malformed LLM output
          // doesn't silently drop the tool call. We still emit a structured
          // error so the UI can surface it.
          if (block.name === 'propose_plan' && !result.isError) {
            try {
              const jsonStr = result.text.trim().startsWith('{')
                ? result.text.trim()
                : result.text.replace(/^.*?\n/, '').trim()
              const data = JSON.parse(jsonStr) as { planId?: string; steps?: string[] }
              if (data.steps && data.planId) {
                emit({ ...scope, type: 'plan', taskId, planId: data.planId, steps: data.steps, status: 'proposed' })
                this.hooks?.onPlan?.(data.planId, data.steps)
              } else {
                emit({ ...scope, type: 'error', taskId, message: 'propose_plan returned JSON without planId + steps' })
              }
            } catch (e) {
              emit({ ...scope, type: 'error', taskId, message: `propose_plan JSON parse error: ${(e as Error).message}` })
            }
          }
          if (block.name === 'set_todos' && !result.isError) {
            try {
              const jsonStr = result.text.trim().startsWith('{')
                ? result.text.trim()
                : result.text.replace(/^.*?\n/, '').trim()
              const data = JSON.parse(jsonStr) as { todos?: Array<{ id: string; text: string; status: 'pending' | 'in_progress' | 'done' }> }
              if (data.todos) {
                emit({ ...scope, type: 'todo', taskId, todos: data.todos })
                this.hooks?.onTodos?.(data.todos)
              } else {
                emit({ ...scope, type: 'error', taskId, message: 'set_todos returned JSON without todos array' })
              }
            } catch (e) {
              emit({ ...scope, type: 'error', taskId, message: `set_todos JSON parse error: ${(e as Error).message}` })
            }
          }
          toolResults.push(this.buildToolResultBlock(block.id, truncatedText, result.images, !!result.isError))
        } else {
          const idx = results.indexOf(entry)
          const block = idx >= 0 ? toolUses[idx] : null
          const msg = entry.reason?.message ?? String(entry.reason)
          if (block) {
            console.error(`[orchestrator] Tool "${block.name}" threw:`, msg)
            emit({ ...scope, type: 'tool_result', taskId, toolId: block.id, name: block.name, result: `Tool crashed: ${msg}`, isError: true })
            toolResults.push(this.buildToolResultBlock(block.id, `Tool crashed: ${msg}`, undefined, true))
          } else {
            console.error(`[orchestrator] Unknown tool rejected:`, msg)
            emit({ ...scope, type: 'error', taskId, message: `Tool error: ${msg}` })
          }
        }
      }

      memory.addToolResults(toolResults)
    }

    emit({ ...scope, type: 'done', taskId, reason: 'end_turn', usage: { input: totalIn, output: totalOut } })
  }

  /**
   * Build a tool_result block for the LLM.
   *
   * TEXT-FIRST: If the model has vision, include image blocks after the text.
   * If the model is text-only, only include the text — the LLM can still
   * reason about the result because the text output is self-sufficient
   * (includes file paths, dimensions, metadata, etc.).
   */
  private buildToolResultBlock(
    toolUseId: string,
    text: string,
    images: string[] | undefined,
    isError: boolean
  ): ToolResultBlock {
    if (this.capabilities.vision && images && images.length > 0) {
      const content: Array<TextBlock | ImageBlock> = [{ type: 'text', text }]
      // L-4: cap at 3 images to bound context-window usage. If the tool
      // returns more, the text block still describes them.
      const included = images.slice(0, 3)
      if (images.length > 3) {
        content.push({ type: 'text', text: `(+${images.length - 3} more images omitted from context)` })
      }
      for (const img of included) {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: img }
        })
      }
      return { type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }
    }

    return {
      type: 'tool_result',
      tool_use_id: toolUseId,
      content: [{ type: 'text', text }],
      is_error: isError
    }
  }
}
