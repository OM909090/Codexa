import { useCallback, useEffect, useRef, useState } from 'react'
import { parseSessionWorkspace, type AgentEvent, type SubAgentStatus, type TodoItem, type WorkspaceId } from '@shared/types'
import type { SessionMessage } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'

/** A diff produced by a tool call. */
export interface TimelineDiff {
  path: string
  added: number
  removed: number
}

export type TimelineItem =
  | { id: string; kind: 'text'; text: string }
  | { id: string; kind: 'thinking'; text: string }
  | {
      id: string
      kind: 'tool'
      toolId: string
      name: string
      input: Record<string, unknown>
      result?: string
      isError?: boolean
      images?: string[]
      diffs: TimelineDiff[]
    }
  | {
      id: string
      kind: 'subagent'
      subAgentId: string
      role: string
      title: string
      status: SubAgentStatus
      detail?: string
      error?: string
      toolName?: string
    }
  | { id: string; kind: 'notice'; text: string; level?: 'info' | 'warn' }

export interface TimelineTask {
  taskId: string
  workspace: WorkspaceId
  title: string
  status: 'running' | 'done' | 'error'
  items: TimelineItem[]
  usage: { inputTokens: number; outputTokens: number; costUsd: number }
  toolCount: number
  /** The agent's live task checklist (from write_todos), if any. */
  todos?: TodoItem[]
  /** Why the task stopped (from the `done` event). Rendered so an abnormal stop
   *  — max steps, provider/tool error, cancellation, or one of the extended
   *  reasons (context_exhausted/rate_limited/tool_failure/model_error/crashed)
   *  — is never silent (S6). Derived from the shared `done` reason union so it
   *  stays in lockstep with the contract; unknown labels fall through to a
   *  generic "Stopped" in MessageList (no new render logic here — that's 2.4). */
  doneReason?: Extract<AgentEvent, { type: 'done' }>['reason']
}

export interface SessionStatus {
  workspace: WorkspaceId
  status: 'idle' | 'running' | 'error'
  title?: string
  toolCount?: number
}

/**
 * Subscribes to the multiplexed `agent:event` stream and reduces it into an
 * ordered list of tasks, each holding text / thinking / tool items. Also tracks
 * per-workspace session status for the fleet view.
 */
export function useAgentStream(scope?: WorkspaceId) {
  const [tasks, setTasks] = useState<TimelineTask[]>([])
  const [statuses, setStatuses] = useState<Record<string, SessionStatus>>({})
  // Track the latest text item per task so deltas append in place.
  const lastTextId = useRef<Record<string, string>>({})
  const lastThinkId = useRef<Record<string, string>>({})
  const seq = useRef(0)
  // taskIds currently flagged hidden (see the `started`/`hidden` handling below).
  const hiddenTasks = useRef<Set<string>>(new Set())

  // Restore: when a session's history arrives, rebuild the timeline from it
  // (scoped to this hook's workspace so the code/assistant panels stay isolated).
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionHistory((sessionId, messages) => {
      const ws = parseSessionWorkspace(sessionId)
      if (scope && ws !== scope) return
      lastTextId.current = {}
      lastThinkId.current = {}
      setTasks(buildRestored(messages as SessionMessage[], ws, () => `r${++seq.current}`))
    })
  }, [scope])

  useEffect(() => {
    if (!hasBridge) return
    const nextId = () => `i${++seq.current}`

    const apply = (e: AgentEvent) => {
      if (e.type === 'session_status') {
        setStatuses((prev) => ({
          ...prev,
          [e.workspace]: {
            workspace: e.workspace,
            status: e.status,
            ...(e.title !== undefined ? { title: e.title } : {}),
            ...(e.toolCount !== undefined ? { toolCount: e.toolCount } : {})
          }
        }))
        return
      }

      // Live computer-use frames are surfaced via tool_result images already;
      // ignore the dedicated frame channel in the timeline reducer.
      if (e.type === 'frame') return

      // Live artifact stream (Canvas-style) is consumed by useArtifacts and
      // rendered in the dock — it must NOT fold into the chat timeline (it would
      // otherwise churn task state on every streamed character for no reason).
      if (e.type === 'artifact_open' || e.type === 'artifact_delta' || e.type === 'artifact_close') return

      // Workspace isolation: only fold in task events for this hook's scope.
      if (scope && e.workspace !== scope) return

      // A `started` event carrying `hidden` is an internally-generated turn
      // (e.g. the island's spoken welcome cue) with no real user message.
      // Remember its taskId so every later event for it (text_delta, tool_call,
      // done, …) is dropped too — otherwise the cue and the agent's `say` tool
      // call would render as a full visible chat task in the Dashboard/Code
      // timelines even though the user never typed or saw it.
      if (e.type === 'started' && e.hidden) {
        hiddenTasks.current.add(e.taskId)
        return
      }
      if (hiddenTasks.current.has(e.taskId)) {
        if (e.type === 'done' || e.type === 'error') hiddenTasks.current.delete(e.taskId)
        return
      }

      setTasks((prev) => {
        const idx = prev.findIndex((t) => t.taskId === e.taskId)
        // Don't materialize a phantom task from a late/stray event that arrives
        // with no existing task — e.g. a `usage`, `done`, `tool_result`, or
        // `diff` landing after the task was cleared. Only genuine task-opening
        // events may create one; otherwise the timeline gets a blank "Task" row.
        const CREATOR = new Set<AgentEvent['type']>([
          'started', 'text_delta', 'thought', 'tool_call', 'subagent', 'notice', 'error', 'todos'
        ])
        if (idx < 0 && !CREATOR.has(e.type)) return prev
        const draft = [...prev]

        const ensure = (): TimelineTask => {
          if (idx >= 0) return { ...draft[idx]! }
          const created: TimelineTask = {
            taskId: e.taskId,
            workspace: e.workspace,
            title: 'Task',
            status: 'running',
            items: [],
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
            toolCount: 0
          }
          draft.push(created)
          return created
        }

        const task = ensure()
        const writeIdx = idx >= 0 ? idx : draft.length - 1

        switch (e.type) {
          case 'started':
            task.title = e.title || task.title
            task.status = 'running'
            break
          case 'text_delta': {
            const lastId = lastTextId.current[e.taskId]
            const last = task.items[task.items.length - 1]
            if (lastId && last && last.kind === 'text' && last.id === lastId) {
              task.items = [...task.items.slice(0, -1), { ...last, text: last.text + e.text }]
            } else {
              const id = nextId()
              lastTextId.current[e.taskId] = id
              task.items = [...task.items, { id, kind: 'text', text: e.text }]
            }
            break
          }
          case 'thought': {
            const lastId = lastThinkId.current[e.taskId]
            const last = task.items[task.items.length - 1]
            if (lastId && last && last.kind === 'thinking' && last.id === lastId) {
              task.items = [...task.items.slice(0, -1), { ...last, text: last.text + e.text }]
            } else {
              const id = nextId()
              lastThinkId.current[e.taskId] = id
              task.items = [...task.items, { id, kind: 'thinking', text: e.text }]
            }
            break
          }
          case 'tool_call':
            lastTextId.current[e.taskId] = ''
            lastThinkId.current[e.taskId] = ''
            task.toolCount += 1
            task.items = [
              ...task.items,
              {
                id: nextId(),
                kind: 'tool',
                toolId: e.toolId,
                name: e.name,
                input: e.input,
                diffs: []
              }
            ]
            break
          case 'tool_result':
            task.items = task.items.map((it) =>
              it.kind === 'tool' && it.toolId === e.toolId
                ? {
                    ...it,
                    result: e.result,
                    ...(e.isError !== undefined ? { isError: e.isError } : {}),
                    ...(e.images !== undefined ? { images: e.images } : {})
                  }
                : it
            )
            break
          case 'diff':
            task.items = task.items.map((it) =>
              it.kind === 'tool' && it.toolId === e.toolId
                ? { ...it, diffs: [...it.diffs, { path: e.path, added: e.added, removed: e.removed }] }
                : it
            )
            break
          case 'subagent': {
            // Break any open text/thinking run so later parent narration starts
            // a fresh item below the subagent rows.
            lastTextId.current[e.taskId] = ''
            lastThinkId.current[e.taskId] = ''
            const idx = task.items.findIndex((it) => it.kind === 'subagent' && it.subAgentId === e.subAgentId)
            const row: TimelineItem = {
              id: idx >= 0 ? task.items[idx]!.id : nextId(),
              kind: 'subagent',
              subAgentId: e.subAgentId,
              role: e.role,
              title: e.title,
              status: e.status,
              ...(e.detail !== undefined ? { detail: e.detail } : {}),
              ...(e.error !== undefined ? { error: e.error } : {}),
              ...(e.toolName !== undefined ? { toolName: e.toolName } : {})
            }
            task.items = idx >= 0 ? task.items.map((it, i) => (i === idx ? row : it)) : [...task.items, row]
            break
          }
          case 'usage':
            task.usage = {
              inputTokens: task.usage.inputTokens + e.inputTokens,
              outputTokens: task.usage.outputTokens + e.outputTokens,
              costUsd: task.usage.costUsd + (e.costUsd ?? 0)
            }
            break
          case 'notice': {
            // Coalesce consecutive notices (retry countdowns) into one row.
            const last = task.items[task.items.length - 1]
            if (last && last.kind === 'notice') {
              task.items = [...task.items.slice(0, -1), { ...last, text: e.text, ...(e.level ? { level: e.level } : {}) }]
            } else {
              task.items = [...task.items, { id: nextId(), kind: 'notice', text: e.text, ...(e.level ? { level: e.level } : {}) }]
            }
            break
          }
          case 'error':
            task.status = 'error'
            task.items = [...task.items, { id: nextId(), kind: 'text', text: `⚠ ${e.message}` }]
            break
          case 'todos':
            task.todos = e.items
            break
          case 'done':
            task.status = e.reason === 'error' ? 'error' : 'done'
            task.doneReason = e.reason
            // Prune the per-task append cursors — they'd otherwise accumulate
            // one dead entry per finished task for the lifetime of the view.
            delete lastTextId.current[e.taskId]
            delete lastThinkId.current[e.taskId]
            break
        }

        draft[writeIdx] = task
        return draft
      })
    }

    const unsub = codexa.onAgentEvent(apply)
    return unsub
  }, [scope])

  // Stable identity: consumers key effects/callbacks on `clear` (Dashboard,
  // CodeWorkspace). A fresh arrow each render made those effects re-subscribe
  // the onSessionCreated IPC listener on every streamed token. Refs + setTasks
  // are stable, so an empty dep array is correct.
  const clear = useCallback(() => {
    setTasks([])
    lastTextId.current = {}
    lastThinkId.current = {}
  }, [])

  return { tasks, statuses, clear }
}

/**
 * Rebuild a timeline from a restored transcript. Each real user message starts
 * a task; assistant turns contribute their narration text AND the tools they
 * called (from the persisted `meta` trail), and the following tool-result turn
 * pairs its results back onto those tool rows by tool_use id. This restores the
 * agent's ACTIONS + OUTCOMES visually — matching what memory reloads — instead
 * of showing only plain text.
 */
function buildRestored(
  messages: SessionMessage[],
  workspace: WorkspaceId,
  nextId: () => string
): TimelineTask[] {
  const tasks: TimelineTask[] = []
  let cur: TimelineTask | null = null
  const fresh = (title: string): TimelineTask => ({
    taskId: nextId(),
    workspace,
    title,
    status: 'done',
    items: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    toolCount: 0
  })
  for (const m of messages) {
    const toolResults = m.toolResults ?? []
    const toolUses = m.toolUses ?? []

    if (m.role === 'user') {
      // A tool-result turn (no text, just results) pairs back onto the current
      // task's tool rows — it must not spawn a blank task.
      if (toolResults.length > 0 && !m.content.trim()) {
        if (cur) {
          for (const r of toolResults) {
            cur.items = cur.items.map((it) =>
              it.kind === 'tool' && it.toolId === r.toolUseId
                ? { ...it, result: r.content, ...(r.isError !== undefined ? { isError: r.isError } : {}) }
                : it
            )
          }
        }
        continue
      }
      cur = fresh(m.content)
      tasks.push(cur)
    } else if (m.role === 'assistant') {
      if (!cur) {
        cur = fresh('')
        tasks.push(cur)
      }
      if (m.content.trim()) {
        cur.items = [...cur.items, { id: nextId(), kind: 'text', text: m.content }]
      }
      for (const tu of toolUses) {
        cur.toolCount += 1
        cur.items = [
          ...cur.items,
          { id: nextId(), kind: 'tool', toolId: tu.id, name: tu.name, input: tu.input ?? {}, diffs: [] }
        ]
      }
    }
  }
  return tasks
}
