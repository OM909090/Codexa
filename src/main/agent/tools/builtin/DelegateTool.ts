import type { ToolDefinition } from '../../types'
import type { AgentEvent, EventScope, WorkspaceId } from '@shared/types'
import type { SessionRunResult, SessionSummary } from '../../core/Session'

/** Workspaces the controller can delegate to (everything except itself). */
const DELEGABLE: WorkspaceId[] = ['code']

export interface DelegationDeps {
  /** Fan-out emit (broadcast to renderer windows). */
  emit: (event: AgentEvent) => void
  /** The controller's own scope, for delegation-marker events. */
  controllerScope: EventScope
  /** Run a task in a workspace's persistent session; resolves with its result. */
  run: (workspace: WorkspaceId, task: string, parentSignal: AbortSignal) => Promise<SessionRunResult>
  /** Current state of every session, for query_workspace_state. */
  listState: () => SessionSummary[]
}

/**
 * Tools that make the Dashboard Assistant the controller/head of the system:
 * it delegates domain work into per-workspace sessions (each with its own
 * context window) and can inspect their live state. Multiple delegate calls in
 * a single assistant turn run concurrently (the Orchestrator Promise.all's the
 * tool_use blocks), giving the parallel fleet behaviour.
 */
export function createDelegationTools(deps: DelegationDeps): ToolDefinition[] {
  const delegate: ToolDefinition = {
    name: 'delegate_to_workspace',
    description:
      'Delegate a task to the code workspace agent, which has its own context window, an IDE toolset ' +
      '(read/apply_patch/diagnostics/tests/git/browser), and persistent memory. ' +
      'Output: "[code] <agent final answer>" on success, or an error string. ' +
      'Use this for substantial programming work: building features, refactors, multi-file changes, ' +
      'or whole web/SaaS products. Answer general/simple questions yourself instead of delegating.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Target workspace',
          enum: DELEGABLE
        },
        task: {
          type: 'string',
          description: 'The full, self-contained task for the workspace agent (it has its own memory).'
        }
      },
      required: ['workspace', 'task']
    },
    destructive: true,
    timeoutMs: 300_000,
    async execute(input, ctx) {
      const workspace = input.workspace as WorkspaceId
      const task = String(input.task ?? '')
      if (!DELEGABLE.includes(workspace)) {
        return { text: `Error: unknown workspace "${workspace}". Valid: ${DELEGABLE.join(', ')}`, isError: true }
      }
      if (!task.trim()) return { text: 'Error: task is required', isError: true }

      deps.emit({
        ...deps.controllerScope,
        type: 'delegation',
        fromWorkspace: deps.controllerScope.workspace,
        toWorkspace: workspace,
        task
      })

      const result = await deps.run(workspace, task, ctx.signal)
      if (!result.ok) {
        return { text: `[${workspace}] failed: ${result.text || 'no output'}`, isError: true }
      }
      return { text: `[${workspace}] ${result.text || '(no textual output; task completed)'}` }
    }
  }

  const queryState: ToolDefinition = {
    name: 'query_workspace_state',
    description:
      'Inspect the live state of all workspace sessions. Output: one line per session with ' +
      'status (idle/running/error), current task title, tool-call count, and token usage. ' +
      'Use this to decide whether to delegate, wait, or report progress.',
    inputSchema: { type: 'object', properties: {} },
    timeoutMs: 5_000,
    async execute() {
      const state = deps.listState()
      if (state.length === 0) return { text: 'No active sessions yet.' }
      const lines = state.map(
        (s) =>
          `${s.workspace}: ${s.status}` +
          (s.title ? ` — "${s.title}"` : '') +
          ` (${s.toolCount} tools, ${s.usage.input + s.usage.output} tok)`
      )
      return { text: lines.join('\n') }
    }
  }

  return [delegate, queryState]
}
