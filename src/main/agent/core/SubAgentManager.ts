import { randomUUID } from 'node:crypto'
import type { ProviderClient } from '../../provider/ProviderClient'
import { detectCapabilities } from '../../provider/capabilities'
import type { ToolRegistry } from '../tools/ToolRegistry'
import type { ToolDefinition } from '../types'
import type { AgentEvent, EventScope } from '@shared/types'
import { ROLE_PROMPTS } from './SystemPrompts'

export type SubAgentRole =
  | 'coder'
  | 'researcher'
  | 'tester'
  | 'reviewer'
  | 'browser-operator'
  | 'desktop-operator'
  | 'architect'
  | 'db-designer'
  | 'auth-builder'
  | 'api-builder'
  | 'billing-builder'
  | 'ui-builder'
  | 'qa-agent'

export interface SubAgentConfig {
  role: SubAgentRole
  task: string
  projectRoot: string
  model?: string
  maxSteps?: number
  allowedTools?: string[]
}

export interface SubAgentResult {
  agentId: string
  role: SubAgentRole
  success: boolean
  result: string
  error?: string
  steps: number
}

const ROLE_TOOLS: Record<SubAgentRole, string[]> = {
  coder: ['read_file', 'write_file', 'apply_patch', 'edit_file', 'get_diagnostics', 'list_directory', 'delete_file', 'file_exists', 'search_files', 'run_command', 'run_tests', 'git_status', 'git_diff', 'git_log', 'git_commit', 'propose_plan', 'set_todos'],
  researcher: ['read_file', 'list_directory', 'search_files', 'web_search', 'fetch_page', 'search_code_online', 'browser_navigate', 'browser_extract_text'],
  tester: ['read_file', 'list_directory', 'search_files', 'run_tests', 'run_command', 'browser_navigate', 'browser_click', 'browser_type', 'browser_key', 'browser_scroll', 'browser_screenshot', 'browser_extract_text'],
  reviewer: ['read_file', 'list_directory', 'search_files', 'git_diff', 'git_log', 'run_command'],
  'browser-operator': ['browser_navigate', 'browser_click', 'browser_type', 'browser_key', 'browser_scroll', 'browser_screenshot', 'browser_extract_text', 'browser_close'],
  'desktop-operator': ['desktop_screenshot', 'desktop_click', 'desktop_type', 'desktop_key', 'desktop_scroll', 'system_info'],
  architect: ['list_directory', 'search_files', 'read_file', 'propose_plan', 'set_todos'],
  'db-designer': ['list_directory', 'search_files', 'read_file', 'write_file', 'apply_patch', 'get_diagnostics', 'run_command'],
  'auth-builder': ['list_directory', 'search_files', 'read_file', 'write_file', 'apply_patch', 'edit_file', 'get_diagnostics', 'run_tests', 'run_command'],
  'api-builder': ['list_directory', 'search_files', 'read_file', 'write_file', 'apply_patch', 'edit_file', 'get_diagnostics', 'run_tests', 'run_command'],
  'billing-builder': ['list_directory', 'search_files', 'read_file', 'write_file', 'apply_patch', 'edit_file', 'get_diagnostics', 'run_tests', 'run_command'],
  'ui-builder': ['list_directory', 'search_files', 'read_file', 'write_file', 'apply_patch', 'edit_file', 'get_diagnostics', 'run_tests', 'run_command'],
  'qa-agent': ['list_directory', 'search_files', 'read_file', 'run_tests', 'run_command', 'browser_navigate', 'browser_click', 'browser_type', 'browser_key', 'browser_scroll', 'browser_screenshot', 'browser_extract_text']
}

/**
 * Spawns and manages sub-agents for the orchestrator. Each sub-agent runs its
 * own ReAct loop with a role-specific system prompt and tool subset.
 */
export class SubAgentManager {
  private running = new Map<string, AbortController>()

  constructor(
    private readonly provider: ProviderClient,
    private readonly registry: ToolRegistry
  ) {}

  async spawn(
    config: SubAgentConfig,
    emit: (event: AgentEvent) => void,
    parentTaskId: string,
    parentSignal?: AbortSignal,
    /** Scope of the parent task so narration lands in the right session/panel. */
    scope: EventScope = { workspace: 'assistant', sessionId: 'ws:assistant' }
  ): Promise<SubAgentResult> {
    // V13: Limit concurrent sub-agents
    if (this.running.size >= 5) {
      return {
        agentId: '',
        role: config.role,
        success: false,
        result: '',
        error: 'Too many concurrent sub-agents',
        steps: 0
      }
    }

    const agentId = randomUUID()
    const ac = new AbortController()
    this.running.set(agentId, ac)

    let parentAbortHandler: (() => void) | null = null
    if (parentSignal) {
      parentAbortHandler = () => ac.abort()
      parentSignal.addEventListener('abort', parentAbortHandler)
    }

    const subTitle = config.task.length > 80 ? config.task.slice(0, 77) + '…' : config.task

    emit({
      ...scope,
      type: 'text_delta',
      taskId: parentTaskId,
      text: `\n[Spawning ${config.role} sub-agent…]\n`
    })

    // Lifecycle event for the Subagent Orchestration UI.
    emit({
      ...scope,
      type: 'subagent',
      action: 'spawned',
      parentTaskId,
      subAgentId: agentId,
      role: config.role,
      title: subTitle,
      steps: 0
    })

    const roleTools = ROLE_TOOLS[config.role]
    const allowedTools = config.allowedTools
      ? (config.allowedTools.includes('*') ? roleTools : roleTools.filter(t => config.allowedTools!.includes(t)))
      : roleTools
    const systemPrompt = ROLE_PROMPTS[config.role]
    const maxSteps = config.maxSteps ?? 8

    try {
      const { Orchestrator } = await import('../Orchestrator')
      const { ToolRegistry } = await import('../tools/ToolRegistry')
      const capabilities = detectCapabilities(config.model ?? 'text-only')

      const subRegistry = new ToolRegistry()
      for (const t of this.registry.list()) {
        if (allowedTools.includes(t.name)) {
          // V2: Exclude MCP tools unless the role explicitly requires them
          const ROLE_MCP_TOOLS: Record<string, string[]> = {}
          if (t.name.startsWith('mcp__') && !ROLE_MCP_TOOLS[config.role]?.includes(t.name)) {
            continue
          }
          // Deep-clone tool definition to prevent shared mutable state
          const cloned: ToolDefinition = {
            ...t,
            inputSchema: JSON.parse(JSON.stringify(t.inputSchema)),
            retry: t.retry ? JSON.parse(JSON.stringify(t.retry)) : undefined
          }
          subRegistry.register(cloned)
        }
      }
      // V3: Inherit parent's approval gate
      const parentApprovalFn = this.registry.getApprovalFn()
      if (parentApprovalFn) subRegistry.setApprovalGate(parentApprovalFn)

      const orchestrator = new Orchestrator(
        this.provider,
        subRegistry,
        systemPrompt,
        config.projectRoot,
        capabilities,
        maxSteps
      )

      let toolCallCount = 0
      let lastText = ''
      const subEmit = (event: AgentEvent) => {
        if (event.type === 'text_delta') {
          lastText += event.text
        }
        if (event.type === 'tool_call') {
          toolCallCount++
          // Surface live progress (incl. which tool) to the Orchestration UI.
          emit({
            ...scope,
            type: 'subagent',
            action: 'progress',
            parentTaskId,
            subAgentId: agentId,
            role: config.role,
            title: `${event.name}`,
            steps: toolCallCount
          })
        }
      }

      await orchestrator.run(agentId, config.task, subEmit, ac.signal)

      // H-10: if the parent signal aborted the run, report cancelled rather
      // than falsely reporting success with partial side-effects.
      if (ac.signal.aborted) {
        emit({
          ...scope,
          type: 'subagent',
          action: 'failed',
          parentTaskId,
          subAgentId: agentId,
          role: config.role,
          title: subTitle,
          error: 'Cancelled by parent'
        })
        return {
          agentId,
          role: config.role,
          success: false,
          result: '',
          error: 'Cancelled by parent',
          steps: toolCallCount
        }
      }

      const result: SubAgentResult = {
        agentId,
        role: config.role,
        success: true,
        result: lastText || 'Sub-agent completed.',
        steps: toolCallCount
      }

      emit({
        ...scope,
        type: 'text_delta',
        taskId: parentTaskId,
        text: `\n[${config.role} sub-agent finished: ${result.result.slice(0, 200)}]\n`
      })

      emit({
        ...scope,
        type: 'subagent',
        action: 'done',
        parentTaskId,
        subAgentId: agentId,
        role: config.role,
        title: subTitle,
        steps: toolCallCount,
        result: result.result.slice(0, 400)
      })

      return result
    } catch (e) {
      const error = (e as Error).message ?? String(e)
      emit({
        ...scope,
        type: 'subagent',
        action: 'failed',
        parentTaskId,
        subAgentId: agentId,
        role: config.role,
        title: subTitle,
        error
      })
      return {
        agentId,
        role: config.role,
        success: false,
        result: '',
        error,
        steps: 0
      }
    } finally {
      if (parentAbortHandler && parentSignal) {
        parentSignal.removeEventListener('abort', parentAbortHandler)
      }
      this.running.delete(agentId)
    }
  }

  cancel(agentId: string): void {
    this.running.get(agentId)?.abort()
  }

  cancelAll(): void {
    for (const ac of this.running.values()) ac.abort()
    this.running.clear()
  }
}
