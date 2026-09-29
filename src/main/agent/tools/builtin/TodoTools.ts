import { createLogger } from '@shared/logger'
import { isWorkspaceId, sessionIdForScopeKey, type TodoItem, type WorkspaceId } from '@shared/types'
import type { IEventBus, IWorkingMemoryService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

const log = createLogger('tools:todos')

/** Max checklist items kept — a plan longer than this is a smell. */
const MAX_TODOS = 30

/**
 * `write_todos` — the agent's live plan/checklist for the current task
 * (assistant and code). The model passes the FULL list
 * each call (overwrite semantics), marking items pending → in_progress →
 * completed as it works. The list is broadcast as a `todos` agent event so the
 * UI renders a ticking checklist. The parent's taskId/workspace are injected by
 * the orchestrator.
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
      // The scope the ContextAssembler reads (the orchestrator injects
      // __scope = memKey). Resolved BEFORE the emit because the event is stamped
      // with the session that scope names — a `todos` event is a timeline row, so
      // an unattributed one would render into whichever session is on screen.
      // The voice scope maps to its permanent session (not unstamped) for the
      // same reason the orchestrator stamps voice runs.
      const scope = typeof input.__scope === 'string' && input.__scope ? input.__scope : workspace
      const sessionId = sessionIdForScopeKey(scope)
      bus.emit('agent:event', { type: 'todos', taskId, workspace, items, ...(sessionId ? { sessionId } : {}) })
      // Persist the plan into Tier-1 working memory, keyed by that same scope.
      // This is what re-pins the checklist into the next turn's prompt and lets it
      // survive a context compaction / app restart, instead of only streaming
      // to the UI and evaporating.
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

/** Map a free-form status string onto the three canonical states. Returns
 *  `undefined` for an unrecognized non-empty value so the caller can count it as
 *  coerced (it still falls back to 'pending'). */
function coerceStatus(raw: unknown): TodoItem['status'] | undefined {
  if (typeof raw !== 'string') return undefined
  const s = raw.toLowerCase().replace(/[\s-]+/g, '_').trim()
  if (['in_progress', 'inprogress', 'doing', 'active', 'current', 'started', 'wip', 'running'].includes(s)) return 'in_progress'
  if (['completed', 'complete', 'done', 'finished', 'closed', 'resolved'].includes(s)) return 'completed'
  if (['pending', 'todo', 'to_do', 'open', 'not_started', 'queued', 'waiting', ''].includes(s)) return 'pending'
  return undefined
}

/**
 * Turn whatever the model sent into a clean checklist. Models are inconsistent
 * about this call, so we accept — instead of rejecting — the common shapes:
 *   • a real array (the advertised contract),
 *   • a JSON STRING of that array (`"[{...}]"`),
 *   • a wrapper object (`{ todos: [...] }` / `{ items: [...] }`),
 *   • items keyed `text` OR `content`/`title`/`task`/`step`/`name`,
 *   • bare strings ("step one"),
 *   • loose status words ("done", "doing", "to-do").
 * Anything unusable is skipped rather than failing the whole call.
 */
function normalizeTodos(raw: unknown): { items: TodoItem[]; truncated: number; coerced: number } {
  let value: unknown = raw
  // A JSON string of the array — parse it before validating.
  if (typeof value === 'string') {
    const trimmed = value.trim()
    try {
      value = trimmed ? JSON.parse(trimmed) : []
    } catch (err) {
      log.warn('write_todos: todos arrived as an unparseable JSON string', err)
      value = []
    }
  }
  // A wrapper object around the list.
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>
    value = Array.isArray(o.todos) ? o.todos : Array.isArray(o.items) ? o.items : []
  }
  if (!Array.isArray(value)) return { items: [], truncated: 0, coerced: 0 }
  const truncated = Math.max(0, value.length - MAX_TODOS)
  const out: TodoItem[] = []
  let coerced = 0
  for (const item of value.slice(0, MAX_TODOS)) {
    // A bare string is a perfectly good pending step.
    if (typeof item === 'string') {
      const t = item.trim()
      if (t) out.push({ text: t, status: 'pending' })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const pick = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    const text = pick(o.text) || pick(o.content) || pick(o.title) || pick(o.task) || pick(o.step) || pick(o.name)
    if (!text) continue
    const status = coerceStatus(o.status)
    if (status === undefined && o.status !== undefined) coerced++
    out.push({ text, status: status ?? 'pending' })
  }
  return { items: out, truncated, coerced }
}
