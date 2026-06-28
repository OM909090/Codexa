import type { ToolDefinition, ToolContext } from '../../types'
import { SubAgentManager, type SubAgentRole } from '../../core/SubAgentManager'
import type { ProviderClient } from '../../../provider/ProviderClient'
import type { ToolRegistry } from '../ToolRegistry'
import type { AgentEvent, EventScope } from '@shared/types'

export function createSubAgentTool(
  provider: ProviderClient,
  registry: ToolRegistry,
  emit: (event: AgentEvent) => void,
  parentTaskId: string,
  projectRoot: string,
  model?: string,
  /** Scope of the owning session, so sub-agent narration is attributed correctly. */
  scope: EventScope = { workspace: 'assistant', sessionId: 'ws:assistant' }
): ToolDefinition {
  const manager = new SubAgentManager(provider, registry)

  return {
    name: 'spawn_subagent',
    description:
      'Spawn a specialist sub-agent for a subtask. Output: "Sub-agent (<role>) completed in <N> steps:\\n<result>" on success or "Sub-agent (<role>) failed: <error>" on failure. Roles: coder (reads/writes/debugs code), researcher (reads/searches/web), tester (runs tests), reviewer (reviews code), browser-operator (web automation), desktop-operator (desktop automation).',
    inputSchema: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          description: 'Role of the sub-agent: coder, researcher, tester, reviewer, browser-operator, desktop-operator',
          enum: ['coder', 'researcher', 'tester', 'reviewer', 'browser-operator', 'desktop-operator']
        },
        task: {
          type: 'string',
          description: 'The specific subtask for the sub-agent to accomplish'
        }
      },
      required: ['role', 'task']
    },
    destructive: true,
    timeoutMs: 120_000,
    async execute(input, ctx: ToolContext) {
      const role = input.role as SubAgentRole
      const task = input.task as string
      if (!role || !task) {
        return { text: 'Error: role and task are required', isError: true }
      }

      // V10: Prevent infinite sub-agent recursion
      const depth = ctx.depth ?? 0
      if (depth >= 3) {
        return { text: 'Maximum sub-agent nesting depth reached', isError: true }
      }

      const result = await manager.spawn(
        { role, task, projectRoot, model },
        emit,
        parentTaskId,
        ctx.signal,
        scope
      )

      if (result.success) {
        return { text: `Sub-agent (${role}) completed in ${result.steps} steps:\n${result.result}` }
      }
      return { text: `Sub-agent (${role}) failed: ${result.error}`, isError: true }
    }
  }
}
