import { COMPACTION_NOTICE_PREFIX, type AgentEvent } from '@shared/types'
import type { TimelineItem, TimelineTask } from './restoreTimeline'

export const MAX_TIMELINE_TASKS = 60
export const MAX_TIMELINE_ITEMS_PER_TASK = 800

export interface AgentStreamState {
  tasks: TimelineTask[]
  nextSeq: number
  droppedTurns: number
}

export function createInitialStreamState(tasks: TimelineTask[] = [], nextSeq = 0): AgentStreamState {
  return { tasks, nextSeq, droppedTurns: 0 }
}

const TASK_CREATOR_EVENTS = new Set<AgentEvent['type']>([
  'started',
  'user_message',
  'text_delta',
  'thought',
  'tool_call',
  'notice',
  'error',
  'todos',
  'media',
  'team_update'
])

/**
 * Pure reducer for a workspace-level `migrated_session` handover event.
 * Keeps id allocation inside state so React StrictMode double-invocations
 * never diverge or mutate external refs.
 */
export function reduceMigratedSession(
  state: AgentStreamState,
  e: Extract<AgentEvent, { type: 'migrated_session' }>
): AgentStreamState {
  const nextSeq = state.nextSeq + 1
  const item: TimelineItem = {
    id: `i${nextSeq}`,
    kind: 'migration',
    title: e.title,
    text: e.text,
    source: e.source
  }
  if (state.tasks.length === 0) {
    return {
      tasks: [
        {
          taskId: `migrated-${e.sessionId ?? e.title}`,
          workspace: e.workspace,
          title: `Migrated session: ${e.title}`,
          status: 'done',
          items: [item],
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          toolCount: 0
        }
      ],
      nextSeq,
      droppedTurns: state.droppedTurns
    }
  }
  const last = state.tasks.length - 1
  const draft = [...state.tasks]
  draft[last] = { ...draft[last]!, items: [...draft[last]!.items, item] }
  return { tasks: draft, nextSeq, droppedTurns: state.droppedTurns }
}

/**
 * Pure reducer folding a single task-scoped `AgentEvent` into the timeline.
 *
 * Why pure (no ref cursor maps): React 19 `<StrictMode>` invokes `setState`
 * updaters twice in dev and discards the second return value. Mutating
 * `lastThinkId` / `lastTextId` / `seq` / `droppedTurns` refs inside the
 * updater desynchronized the ref from the committed item id, causing EVERY
 * subsequent `thought` or `text_delta` to append a brand-new duplicate block.
 *
 * Inspecting `task.items[task.items.length - 1]` directly and advancing
 * `nextSeq` / `droppedTurns` inside returned state is completely idempotent
 * under StrictMode and concurrent retries.
 */
export function reduceAgentEvent(
  state: AgentStreamState,
  e: AgentEvent,
  opts?: { maxTasks?: number; maxItemsPerTask?: number }
): AgentStreamState {
  if (
    e.type === 'session_status' ||
    e.type === 'frame' ||
    e.type === 'artifact_open' ||
    e.type === 'artifact_delta' ||
    e.type === 'artifact_close' ||
    e.type === 'migrated_session'
  ) {
    return state
  }

  const maxTasks = opts?.maxTasks ?? MAX_TIMELINE_TASKS
  const maxItemsPerTask = opts?.maxItemsPerTask ?? MAX_TIMELINE_ITEMS_PER_TASK

  const prev = state.tasks
  const idx = prev.findIndex((t) => t.taskId === e.taskId)
  if (idx < 0 && !TASK_CREATOR_EVENTS.has(e.type)) return state

  const draft = [...prev]
  let nextSeq = state.nextSeq
  let droppedTurns = state.droppedTurns
  const allocId = (): string => `i${++nextSeq}`

  const task: TimelineTask =
    idx >= 0
      ? { ...draft[idx]! }
      : {
          taskId: e.taskId,
          workspace: e.workspace,
          title: 'Task',
          status: 'running',
          items: [],
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
          toolCount: 0
        }
  const writeIdx = idx >= 0 ? idx : draft.length
  if (idx < 0) draft.push(task)

  switch (e.type) {
    case 'started':
      task.title = e.title || task.title
      task.status = 'running'
      // Live turn start time — the only wall-clock time a live turn has
      // (events carry no timestamp). Guarded so a StrictMode double-invoke
      // keeps the first stamp instead of minting a second one.
      if (task.createdAt === undefined) task.createdAt = Date.now()
      if (e.conversationId) task.conversationId = e.conversationId
      break

    case 'user_message':
      task.userText = e.text
      if (task.createdAt === undefined) task.createdAt = Date.now()
      if (e.source) task.source = e.source
      if (e.images && e.images.length > 0) task.userImages = e.images
      break

    case 'text_delta': {
      if (!e.text) break
      const last = task.items[task.items.length - 1]
      // A provider emitting whitespace-only text chunks (e.g. "\n") between
      // reasoning chunks must not split an active thinking block into duplicates.
      if (last && last.kind === 'thinking' && e.text.trim() === '') {
        break
      }
      if (last && last.kind === 'text' && !last.text.startsWith('⚠ ')) {
        task.items = [...task.items.slice(0, -1), { ...last, text: last.text + e.text }]
      } else {
        task.items = [...task.items, { id: allocId(), kind: 'text', text: e.text }]
      }
      break
    }

    case 'thought': {
      if (!e.text) break
      const last = task.items[task.items.length - 1]
      if (last && last.kind === 'thinking') {
        task.items = [...task.items.slice(0, -1), { ...last, text: last.text + e.text }]
      } else {
        task.items = [...task.items, { id: allocId(), kind: 'thinking', text: e.text }]
      }
      break
    }

    case 'tool_call': {
      const safeName = typeof e.name === 'string' && e.name.trim() ? e.name : 'tool'
      const safeInput =
        e.input && typeof e.input === 'object' && !Array.isArray(e.input) ? e.input : {}
      task.toolCount += 1
      task.items = [
        ...task.items,
        {
          id: allocId(),
          kind: 'tool',
          toolId: e.toolId,
          name: safeName,
          input: safeInput,
          diffs: []
        }
      ]
      break
    }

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

    case 'media': {
      const tItems = task.items
      let anchorIdx = tItems.length - 1
      while (anchorIdx >= 0) {
        const it = tItems[anchorIdx]
        if (!it || it.kind !== 'tool') break
        if (!(it.name === 'post_media' && !it.isError)) break
        anchorIdx--
      }
      const anchor = anchorIdx >= 0 ? tItems[anchorIdx] : undefined
      if (anchor && anchor.kind === 'media') {
        task.items = [
          ...tItems.slice(0, anchorIdx),
          { ...anchor, media: [...anchor.media, ...e.media] },
          ...tItems.slice(anchorIdx + 1)
        ]
      } else {
        task.items = [...tItems, { id: allocId(), kind: 'media', media: e.media }]
      }
      break
    }

    case 'diff':
      task.items = task.items.map((it) =>
        it.kind === 'tool' && it.toolId === e.toolId
          ? {
              ...it,
              diffs: [
                ...it.diffs,
                {
                  path: e.path,
                  added: e.added,
                  removed: e.removed,
                  ...(e.before !== undefined ? { before: e.before } : {}),
                  ...(e.after !== undefined ? { after: e.after } : {}),
                  ...(e.line !== undefined ? { line: e.line } : {})
                }
              ]
            }
          : it
      )
      break

    case 'team_update':
      task.items = [
        ...task.items,
        {
          id: allocId(),
          kind: 'team_update',
          teamId: e.teamId,
          title: e.title,
          text: e.text
        }
      ]
      break

    case 'usage':
      task.usage = {
        inputTokens: task.usage.inputTokens + e.inputTokens,
        outputTokens: task.usage.outputTokens + e.outputTokens,
        costUsd: task.usage.costUsd + (e.costUsd ?? 0)
      }
      // The resolved model id for this turn — the only place the live
      // timeline learns it. Restored turns have no model to show.
      if (e.model) task.model = e.model
      break

    case 'notice': {
      const last = task.items[task.items.length - 1]
      if (last && last.kind === 'notice') {
        task.items = [
          ...task.items.slice(0, -1),
          { ...last, text: e.text, ...(e.level ? { level: e.level } : {}) }
        ]
      } else {
        task.items = [
          ...task.items,
          { id: allocId(), kind: 'notice', text: e.text, ...(e.level ? { level: e.level } : {}) }
        ]
      }
      break
    }

    case 'call': {
      const label =
        e.status === 'ringing' || e.status === 'requested' || e.status === 'queued'
          ? `📞 Calling the owner (call ${e.callId}, ${e.status})…`
          : `📞 Call ${e.callId} ended: ${e.status}`
      const last = task.items[task.items.length - 1]
      if (last && last.kind === 'notice' && last.text.startsWith('📞 Call ')) {
        task.items = [...task.items.slice(0, -1), { ...last, text: label }]
      } else {
        task.items = [...task.items, { id: allocId(), kind: 'notice', text: label }]
      }
      break
    }

    case 'compaction_report': {
      const row: Extract<TimelineItem, { kind: 'compaction' }> = {
        id: allocId(),
        kind: 'compaction',
        at: e.at,
        compactedMessages: e.compactedMessages,
        tokensAfter: e.tokensAfter,
        contextWindow: e.contextWindow,
        summary: e.summary,
        llm: e.llm,
        ...(e.pending !== undefined ? { pending: e.pending } : {}),
        ...(e.model ? { model: e.model } : {}),
        ...(e.skipReason ? { skipReason: e.skipReason } : {}),
        ...(typeof e.usableContext === 'number' ? { usableContext: e.usableContext } : {}),
        ...(typeof e.contextBefore === 'number' ? { contextBefore: e.contextBefore } : {}),
        ...(typeof e.contextAfter === 'number' ? { contextAfter: e.contextAfter } : {})
      }
      const at = task.items.findIndex((it) => it.kind === 'compaction' && it.at === e.at)
      const prevRow = at >= 0 ? task.items[at] : undefined
      if (prevRow) {
        task.items = [...task.items.slice(0, at), { ...row, id: prevRow.id }, ...task.items.slice(at + 1)]
        break
      }
      const trailing = task.items[task.items.length - 1]
      if (trailing && trailing.kind === 'notice' && trailing.text.startsWith(COMPACTION_NOTICE_PREFIX)) {
        task.items = [...task.items.slice(0, -1), { ...row, id: trailing.id }]
      } else {
        task.items = [...task.items, row]
      }
      break
    }

    case 'error':
      if (task.status !== 'running') task.status = 'error'
      task.items = [...task.items, { id: allocId(), kind: 'text', text: `⚠ ${e.message}` }]
      break

    case 'todos':
      task.todos = e.items
      break

    case 'done':
      task.status = e.reason === 'error' ? 'error' : 'done'
      task.doneReason = e.reason
      break
  }

  if (task.items.length > maxItemsPerTask) {
    task.items = task.items.slice(task.items.length - maxItemsPerTask)
  }
  draft[writeIdx] = task

  if (draft.length > maxTasks) {
    const dropped = draft.splice(0, draft.length - maxTasks)
    for (const d of dropped) {
      if (d.userText !== undefined || (d.userImages?.length ?? 0) > 0) droppedTurns++
    }
  }

  return { tasks: draft, nextSeq, droppedTurns }
}
