import { isWorkspaceId, type WorkspaceId } from '@shared/types'
import type { ISubAgentService, SubAgentSpec, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/**
 * `spawn_subagents` — the parent orchestrator's tool for delegating focused
 * subtasks to parallel subagents. Each subagent runs in an isolated context
 * with a restricted tool set (whatever is visible in the parent's workspace)
 * and full error recovery; the aggregated result comes back as this tool's
 * output. Exposure is governed by the tool's `workspaces` visibility, not a
 * hardcoded runtime check.
 *
 * The parent's taskId + workspace are injected by the orchestrator as
 * `__taskId` / `__workspace`, so the model never supplies them and every
 * subagent's stream is correctly attributed to the parent task in the UI.
 */
export function createSubAgentTools(subagents: ISubAgentService): Tool[] {
  const spawn: Tool = {
    name: 'spawn_subagents',
    description:
      'Delegate one or more focused subtasks to parallel subagents and get their combined results. ' +
      'Use this to break a large job into independent pieces (e.g. backend, frontend, tests) that can ' +
      'run at the same time. Give each subagent only what it needs — a role, a concrete task, and any ' +
      'constraints/context — NOT the whole conversation. Subagents run with isolated context and cannot ' +
      'spawn further subagents. Prefer 2–5 well-scoped subagents over one broad one; keep truly ' +
      'dependent work in the same subagent. You will receive a summary of what each accomplished.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    // Orchestrating subagents can take minutes — exempt from the 30s tool cap.
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        agents: {
          type: 'array',
          description: 'The subagents to spawn (run in parallel).',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', description: 'The subagent persona, e.g. "Backend Engineer".' },
              task: { type: 'string', description: 'The concrete, self-contained task to accomplish.' },
              goal: { type: 'string', description: 'Optional higher-level goal for context.' },
              constraints: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional hard constraints (stack, conventions, files to avoid).'
              },
              context: { type: 'string', description: 'Optional extra context (a spec/API contract snippet).' },
              id: { type: 'string', description: 'Optional stable id so other subagents can declare a dependency on this one.' },
              dependsOn: {
                type: 'array',
                items: { type: 'string' },
                description: 'Ids of subagents that must finish before this one starts (a DAG edge). A dependent receives its upstreams\u2019 summaries + shared artifacts as context. Use this to sequence work (e.g. an analyzer that depends on a mapper) instead of assuming order.'
              }
            },
            required: ['task']
          }
        }
      },
      required: ['agents']
    },
    async run(input, signal): Promise<ToolResult> {
      const parentTaskId = typeof input.__taskId === 'string' ? input.__taskId : ''
      // Reject a missing parent id rather than defaulting to '' — an empty key
      // collapses the per-task spawn budget AND telemetry attribution across
      // every unrelated task that also lacked it.
      if (!parentTaskId) {
        return { text: 'Internal error: missing parent task id; cannot spawn subagents.', isError: true }
      }
      // Exposure is controlled by the tool's `workspaces` visibility (the
      // registry only offers this tool where it's listed), so any workspace
      // that can see it may spawn — no hardcoded workspace restriction here.
      const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      const specs = normalizeSpecs(input.agents)
      if (specs.length === 0) {
        return { text: 'Provide `agents` as a non-empty array of { role, task }.', isError: true }
      }
      try {
        // Pass the PARENT's scope (the orchestrator injects `__scope` = its
        // memory key) so the subagents' artifacts land where this task will read
        // them. Without it they were written under the bare workspace and were
        // invisible to any task running in a non-default lane (Wave 3.6).
        const rootScope = typeof input.__scope === 'string' ? input.__scope : undefined
        const summary = await subagents.spawnBatch(parentTaskId, workspace, specs, signal, rootScope)
        return { text: summary }
      } catch (err) {
        // A batch that throws must surface as a graceful tool error, not reject
        // the parent turn.
        return { text: `Subagent batch failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  return [spawn]
}

export function normalizeSpecs(raw: unknown): SubAgentSpec[] {
  if (!Array.isArray(raw)) return []
  const out: SubAgentSpec[] = []
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const task = typeof o.task === 'string' ? o.task.trim() : ''
    if (!task) continue
    out.push({
      role: typeof o.role === 'string' && o.role.trim() ? o.role.trim() : 'Assistant',
      task,
      goal: typeof o.goal === 'string' ? o.goal.trim() : undefined,
      constraints: Array.isArray(o.constraints) ? o.constraints.filter((c): c is string => typeof c === 'string').slice(0, 20) : undefined,
      context: typeof o.context === 'string' ? o.context : undefined,
      // A caller-supplied stable id + dependency edges let the parent declare a
      // DAG (e.g. analyzer dependsOn mapper); the scheduler honors both. Dropped
      // before → dependency ordering was unreachable via the tool (S13).
      id: typeof o.id === 'string' && o.id.trim() ? o.id.trim() : undefined,
      dependsOn: Array.isArray(o.dependsOn)
        ? o.dependsOn.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).slice(0, 8)
        : undefined
    })
  }
  return out
}
