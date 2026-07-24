import { isWorkspaceId, type TodoItem, type WorkspaceId } from '@shared/types'
import type { IEventBus, IWorkingMemoryService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

/** Max checklist items kept — a plan longer than this is a smell. */
const MAX_TODOS = 30

/**
 * `write_todos` — the agent's live plan/checklist for the current task
 * (assistant + code). The model passes the FULL list each call (overwrite
 * semantics), marking items pending → in_progress → completed as it works. The
 * list is broadcast as a `todos` agent event so the UI renders a ticking
 * checklist. The parent's taskId/workspace are injected by the orchestrator.
 */
export function createTodoTools(bus: IEventBus, workingMemory?: IWorkingMemoryService): Tool[] {
  const writeTodos: Tool = {
    name: 'write_todos',
    description:
      'Maintain a visible checklist of the steps for the CURRENT task. Call it at the start of any ' +
      'multi-step job to lay out the plan, then call it again to update statuses as you go — mark the ' +
      'step you are on as "in_progress" and finished steps as "completed". Always pass the COMPLETE ' +
      'list (it replaces the previous one). Keep items short and action-oriented. Skip it for trivial ' +
      'one-step requests.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: 'The full, ordered checklist.',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: 'Short description of the step.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Current status.' }
            },
            required: ['text', 'status']
          }
        }
      },
      required: ['todos']
    },
    async run(input): Promise<ToolResult> {
      const workspace: WorkspaceId = isWorkspaceId(input.__workspace) ? input.__workspace : 'assistant'
      const taskId = typeof input.__taskId === 'string' ? input.__taskId : ''
      const { items, truncated, coerced } = normalizeTodos(input.todos)
      if (items.length === 0) return { text: 'Provide `todos` as a non-empty array of { text, status }.', isError: true }
      bus.emit('agent:event', { type: 'todos', taskId, workspace, items })
      // Persist the plan into Tier-1 working memory, keyed by the SAME scope the
      // ContextAssembler reads (the orchestrator injects __scope = memKey). This
      // is what re-pins the checklist into the next turn's prompt and lets it
      // survive a context compaction / app restart, instead of only streaming
      // to the UI and evaporating.
      const scope = typeof input.__scope === 'string' && input.__scope ? input.__scope : workspace
      workingMemory?.setPlan(scope, items)
      const done = items.filter((t) => t.status === 'completed').length
      const current = items.find((t) => t.status === 'in_progress')
      // Surface silent normalization so the model can correct itself instead of
      // assuming the list it sent was stored verbatim.
      const notes: string[] = []
      if (truncated > 0) notes.push(`${truncated} item(s) beyond the ${MAX_TODOS}-item cap were dropped`)
      if (coerced > 0) notes.push(`${coerced} item(s) had an invalid status set to "pending"`)
      const noteText = notes.length ? ` (note: ${notes.join('; ')})` : ''
      return {
        text: `Plan updated (${done}/${items.length} done)${current ? `. Now: ${current.text}` : ''}${noteText}.`
      }
    }
  }

  return [writeTodos]
}

function normalizeTodos(raw: unknown): { items: TodoItem[]; truncated: number; coerced: number } {
  if (!Array.isArray(raw)) return { items: [], truncated: 0, coerced: 0 }
  const truncated = Math.max(0, raw.length - MAX_TODOS)
  const out: TodoItem[] = []
  let coerced = 0
  for (const item of raw.slice(0, MAX_TODOS)) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const text = typeof o.text === 'string' ? o.text.trim() : ''
    if (!text) continue
    const validStatus = o.status === 'in_progress' || o.status === 'completed' || o.status === 'pending'
    if (!validStatus && o.status !== undefined) coerced++
    const status = o.status === 'in_progress' || o.status === 'completed' ? o.status : 'pending'
    out.push({ text, status })
  }
  return { items: out, truncated, coerced }
}
