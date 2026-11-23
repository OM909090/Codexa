import { useCallback, useEffect, useRef, useState } from 'react'
import { COMPACTION_NOTICE_PREFIX, agentEventIsForShownSession, parseSessionWorkspace, type AgentEvent, type WorkspaceId } from '@shared/types'
import type { SessionMessage } from '@shared/ipc'
import { WA_MASTER_CONVERSATION_ID } from '@shared/waMaster'
import { codexa, hasBridge } from '../lib/api'
import { buildRestored, type TimelineItem, type TimelineTask } from '../lib/restoreTimeline'

// The timeline data model + the pure transcript rebuild live in `lib/` so they
// can be unit-tested without the preload bridge. Re-exported here so every
// existing importer of these types keeps working unchanged.
export type { TimelineDiff, TimelineItem, TimelineTask } from '../lib/restoreTimeline'

export interface SessionStatus {
  workspace: WorkspaceId
  status: 'idle' | 'running' | 'error'
  title?: string
  toolCount?: number
}

/**
 * Timeline ceilings.
 *
 * Neither list had a bound, and the Code workspace is latch-mounted for the life
 * of the window — so `tasks` grew by one per turn indefinitely, and a long agent
 * run appended items without limit (each `text_delta` also rebuilds the item
 * array, so an unbounded list makes streaming quadratic). The oldest entries are
 * dropped: the recent end is what is on screen, and the durable transcript lives
 * in the database.
 */
const MAX_TASKS = 60
const MAX_ITEMS_PER_TASK = 800

/**
 * Subscribes to the multiplexed `agent:event` stream and reduces it into an
 * ordered list of tasks, each holding text / thinking / tool items. Also tracks
 * per-workspace session status for the fleet view.
 */
export interface AgentStreamOptions {
  /**
   * Pin the timeline to ONE session (a subagent's child session). The workspace's
   * active session is then ignored: the transcript is loaded from that session and
   * only its own live events are folded in. `null` = pinned with nothing selected
   * yet, which renders empty rather than another session's activity.
   */
  sessionId: string | null
}

export function useAgentStream(scope?: WorkspaceId, opts?: AgentStreamOptions) {
  const [tasks, setTasks] = useState<TimelineTask[]>([])
  const [statuses, setStatuses] = useState<Record<string, SessionStatus>>({})
  // Track the latest text item per task so deltas append in place.
  const lastTextId = useRef<Record<string, string>>({})
  const lastThinkId = useRef<Record<string, string>>({})
  const seq = useRef(0)
  // taskIds currently flagged hidden (see the `started`/`hidden` handling below).
  const hiddenTasks = useRef<Set<string>>(new Set())
  // The session id whose transcript is currently on screen for this scope, so a
  // deletion of exactly that session can clear the view in real time (a deletion
  // of some OTHER session in the workspace must NOT clear what you're looking at).
  const shownSessionId = useRef<string | null>(null)
  /**
   * How many USER PROMPTS have been dropped off the top of the timeline.
   *
   * WHY: the conversation revert passes the ordinal of a prompt to the backend,
   * which counts prompts across the WHOLE persisted transcript — while the
   * timeline keeps only the last {@link MAX_TASKS} turns. The two indexes
   * therefore drifted apart, and "Revert this turn" on the oldest visible
   * prompt truncated the session from its FIRST prompt — the whole conversation
   * wiped, reported as success. The offset restores the missing count.
   */
  const droppedTurns = useRef(0)
  // Pinned mode (see AgentStreamOptions). Read from refs by the long-lived listeners.
  const pinnedRef = useRef(false)
  pinnedRef.current = opts !== undefined

  // Pinned mode: load the pinned session's own transcript — never the active one.
  useEffect(() => {
    if (!opts || !hasBridge) return
    const id = opts.sessionId
    shownSessionId.current = id
    lastTextId.current = {}
    lastThinkId.current = {}
    droppedTurns.current = 0
    if (!id) {
      setTasks([])
      return
    }
    let alive = true
    void codexa
      .getSessionMessages(id)
      .then((messages) => {
        if (!alive) return
        const ws = parseSessionWorkspace(id) ?? scope ?? 'assistant'
        setTasks(buildRestored(messages as SessionMessage[], ws, () => `r${++seq.current}`))
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // Keyed on the id, not the options object (callers pass a fresh literal each render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts?.sessionId, scope])

  // Restore: when a session's history arrives, rebuild the timeline from it
  // (scoped to this hook's workspace so the code/assistant panels stay isolated).
  // The shown session id is tracked so a deletion of THAT session can clear the
  // transcript in real time (below).
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionHistory((sessionId, messages) => {
      // A pinned timeline never follows the workspace's active session.
      if (pinnedRef.current) return
      const ws = parseSessionWorkspace(sessionId)
      if (scope && ws !== scope) return
      // A history payload whose session id carries no recognizable workspace is
      // dropped rather than rendered as the owner's: `parseSessionWorkspace` fails
      // closed now, and an unscoped view has no basis to claim it.
      if (!ws) return
      if (ws === 'whatsapp') {
        const isMaster = sessionId === WA_MASTER_CONVERSATION_ID || sessionId.startsWith('ws:wa-master-')
        const restored = buildRestored(
          messages as SessionMessage[],
          ws,
          () => `r${++seq.current}`,
          isMaster ? WA_MASTER_CONVERSATION_ID : undefined
        )
        if (isMaster) {
          setTasks((prev) => [
            ...prev.filter((t) => t.conversationId !== WA_MASTER_CONVERSATION_ID),
            ...restored
          ])
        } else {
          // Preserve wa-master tasks when an unrelated WhatsApp contact session history arrives.
          setTasks((prev) => [
            ...prev.filter((t) => t.conversationId === WA_MASTER_CONVERSATION_ID),
            ...restored
          ])
        }
        return
      }
      shownSessionId.current = sessionId
      lastTextId.current = {}
      lastThinkId.current = {}
      // A rebuilt transcript covers the WHOLE session again, so nothing is
      // dropped: the prompt ordinals start from zero.
      droppedTurns.current = 0
      setTasks(buildRestored(messages as SessionMessage[], ws, () => `r${++seq.current}`))
    })
  }, [scope])

  // A brand-new session for this workspace becomes the shown session.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionCreated((sessionId) => {
      if (pinnedRef.current) return
      if (scope && parseSessionWorkspace(sessionId) !== scope) return
      shownSessionId.current = sessionId
    })
  }, [scope])

  // Real-time delete: if the session currently on screen is deleted (here or
  // from anywhere), clear its transcript immediately instead of leaving a
  // now-orphaned conversation visible until the next navigation.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionDeleted((sessionId) => {
      if (pinnedRef.current) return
      if (scope && parseSessionWorkspace(sessionId) !== scope) return
      if (!shownSessionId.current || sessionId !== shownSessionId.current) return
      droppedTurns.current = 0
      hiddenTasks.current.clear()
      shownSessionId.current = null
      lastTextId.current = {}
      lastThinkId.current = {}
      setTasks([])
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

      // NOTE: `compaction_report` used to be dropped here ("not a chat timeline
      // row"), which is why a compaction was invisible in the transcript apart
      // from a bare one-line notice: the SUMMARY existed only in the collapsed
      // per-workspace dropdown, so an LLM summary that did land looked like it
      // never ran. It now folds into the timeline as a checkpoint row (see the
      // `compaction_report` case below) AND still feeds that dropdown, which
      // subscribes to the same event independently.

      // Workspace isolation: only fold in task events for this hook's scope.
      if (scope && e.workspace !== scope) return

      // SESSION isolation. The workspace filter above is not enough for
      // assistant/code, which hold several sessions at once: a task
      // streaming in session B passed it and rendered into whichever session's
      // transcript was open — text, tool rows and `started` titles from a
      // conversation the user was not looking at, and (because `notice` is a
      // task-creating event) phantom "Task" rows with no user message.
      //
      // FAILS OPEN on purpose, in both directions:
      //  • no `sessionId` on the event — the single-session surfaces (voice, the
      //    channel bridges) never stamp one, and their views show a workspace-wide
      //    strip across contacts. Dropping those would blank the strip.
      //  • no shown session yet — nothing has hydrated, so there is no session to
      //    contradict; rendering is the only useful behaviour.
      // Only a genuine, known mismatch drops the event. The predicate is pure and
      // lives in `shared/` so this rule has one definition (and is testable in
      // Node, where importing this hook would pull in `window`).
      // A pinned timeline admits ONLY its own session's events (no fail-open: an
      // unstamped event must not paint into a subagent's transcript).
      const isWaMasterEvent =
        e.workspace === 'whatsapp' && 'conversationId' in e && e.conversationId === WA_MASTER_CONVERSATION_ID
      const admitted = pinnedRef.current
        ? e.sessionId !== undefined && e.sessionId === shownSessionId.current
        : isWaMasterEvent || agentEventIsForShownSession(e.sessionId, shownSessionId.current)
      if (!admitted) return

      // A MIGRATED session's handover. It is a WORKSPACE-level event (no task),
      // so it is handled before the task lookup below and joins the LAST task
      // of the conversation — the working session the owner is looking at. The
      // owner must SEE the handover land the moment it is written, without
      // reloading the session.
      if (e.type === 'migrated_session') {
        const item: TimelineItem = {
          id: `i${++seq.current}`,
          kind: 'migration',
          title: e.title,
          text: e.text,
          source: e.source
        }
        setTasks((prev) => {
          if (prev.length === 0) {
            return [
              {
                taskId: `migrated-${e.sessionId ?? e.title}`,
                workspace: e.workspace,
                title: `Migrated session: ${e.title}`,
                status: 'done',
                items: [item],
                usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
                toolCount: 0
              }
            ]
          }
          const last = prev.length - 1
          const draft = [...prev]
          draft[last] = { ...draft[last]!, items: [...draft[last]!.items, item] }
          return draft
        })
        return
      }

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
          'started', 'user_message', 'text_delta', 'thought', 'tool_call', 'notice', 'error', 'todos', 'media', 'team_update'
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
            if (e.conversationId) task.conversationId = e.conversationId
            break
          case 'user_message':
            // The opening user message: render its exact text + images as a real
            // message block (see MessageList), not just the derived title.
            task.userText = e.text
            if (e.source) task.source = e.source
            if (e.images && e.images.length > 0) task.userImages = e.images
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
          case 'media':
            // Media the agent POSTED into the conversation (the `post_media`
            // tool) — rendered inline in the transcript as a media DECK.
            //
            // CONSECUTIVE posts merge into ONE deck: six pictures in a turn
            // are six tiles of a set, not six separate blocks stacked down the
            // transcript. Break any open text run first, so the narration that
            // follows starts a fresh item BELOW the deck.
            lastTextId.current[e.taskId] = ''
            lastThinkId.current[e.taskId] = ''
            const tItems = task.items
            // CONSECUTIVE posts merge into ONE deck: six pictures in a turn
            // are six tiles of a set, not six separate blocks stacked down the
            // transcript. The hidden successful post_media tool rows between two
            // posts are TOLERATED (they render as nothing), so a turn of N posts
            // from N separate tool calls lands as ONE grid instead of N stacked
            // single-image decks. Anything else between the posts breaks the merge,
            // so the narration that follows starts a fresh item BELOW the deck.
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
              task.items = [...tItems, { id: nextId(), kind: 'media', media: e.media }]
            }
            break
          case 'diff':
            task.items = task.items.map((it) =>
              it.kind === 'tool' && it.toolId === e.toolId
                ? {
                    ...it,
                    diffs: [
                      ...it.diffs,
                      { path: e.path, added: e.added, removed: e.removed, ...(e.before !== undefined ? { before: e.before } : {}), ...(e.after !== undefined ? { after: e.after } : {}), ...(e.line !== undefined ? { line: e.line } : {}) }
                    ]
                  }
                : it
            )
            break
          case 'team_update':
            task.items = [
              ...task.items,
              {
                id: nextId(),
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
          case 'call': {
            // A voice call the agent placed, or its completion. Rendered as a
            // notice row so the timeline shows the call without a new item
            // kind — the call panel (not the chat timeline) is the rich view.
            const label =
              e.status === 'ringing' || e.status === 'requested' || e.status === 'queued'
                ? `📞 Calling the owner (call ${e.callId}, ${e.status})…`
                : `📞 Call ${e.callId} ended: ${e.status}`
            const last = task.items[task.items.length - 1]
            if (last && last.kind === 'notice' && last.text.startsWith('📞 Call ')) {
              task.items = [...task.items.slice(0, -1), { ...last, text: label }]
            } else {
              task.items = [...task.items, { id: nextId(), kind: 'notice', text: label }]
            }
            break
          }
          case 'compaction_report': {
            // The inline compaction CHECKPOINT — one composite row per cycle.
            //
            // Two things make this an upsert rather than an append:
            //  • the cycle emits TWICE (instant deterministic digest, then the
            //    LLM summary), both carrying the same `at`, so the second emit
            //    must UPGRADE the existing row in place — appending would leave a
            //    stale "summarizing…" checkpoint above the finished one; and
            //  • the seam emits its plain `COMPACTION_NOTICE_PREFIX` notice
            //    immediately before this, so that row is ABSORBED here (reusing
            //    its id to keep React's keys stable) instead of leaving a bare
            //    line stacked above the checkpoint that supersedes it.
            const row: Extract<TimelineItem, { kind: 'compaction' }> = {
              id: nextId(),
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
            // Only `done` ends a run. An error while it is still running may be
            // followed by an automatic recovery, and the backend always sends
            // `done` afterwards. Flipping to 'error' here made the view read idle
            // mid-recovery: the Stop button vanished and a new prompt could be
            // sent over the still-running task.
            if (task.status !== 'running') task.status = 'error'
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

        // BOUND both dimensions. The Code workspace stays mounted for the life of
        // the app, so neither list ever shrank on its own: `tasks` grew once per
        // turn forever, and a single long agent run could accumulate tens of
        // thousands of items. Dropping the OLDEST is right for a timeline — the
        // recent end is what the user is reading, and the full transcript is on
        // disk. Trimming here (rather than in each `case`) covers every event type.
        if (task.items.length > MAX_ITEMS_PER_TASK) {
          task.items = task.items.slice(task.items.length - MAX_ITEMS_PER_TASK)
        }
        draft[writeIdx] = task
        if (draft.length > MAX_TASKS) {
          const dropped = draft.splice(0, draft.length - MAX_TASKS)
          // Release the per-task delta cursors for the tasks we just dropped, so
          // those maps don't outlive their timeline rows.
          for (const d of dropped) {
            delete lastTextId.current[d.taskId]
            delete lastThinkId.current[d.taskId]
            hiddenTasks.current.delete(d.taskId)
            // Count the USER PROMPTS that fell off the top: the conversation
            // revert's ordinal is relative to the WHOLE transcript, so without
            // this the ordinals drift and the backend reverts the wrong turn.
            if (d.userText !== undefined || (d.userImages?.length ?? 0) > 0) droppedTurns.current++
          }
        }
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
    droppedTurns.current = 0
  }, [])

  return {
    tasks,
    statuses,
    clear,
    turnOffset: droppedTurns.current,
    /**
     * The id of the session whose transcript is currently on screen.
     *
     * Exposed so a surface can bind an action to the EXACT session the user is
     * looking at (e.g. a migration destination) instead of resolving "the
     * current session" later, when it may have changed.
     */
    shownSessionId: shownSessionId.current
  }
}

/**
 * Rebuild a timeline from a restored transcript. Each real user message starts
 * a task; assistant turns contribute their narration text AND the tools they
 * called (from the persisted `meta` trail), and the following tool-result turn
 * pairs its results back onto those tool rows by tool_use id. This restores the
 * agent's ACTIONS + OUTCOMES visually — matching what memory reloads — instead
 * of showing only plain text.
 */
