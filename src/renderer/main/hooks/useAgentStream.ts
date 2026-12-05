import { useCallback, useEffect, useRef, useState } from 'react'
import { agentEventIsForShownSession, parseSessionWorkspace, type AgentEvent, type WorkspaceId } from '@shared/types'
import type { SessionMessage } from '@shared/ipc'
import { WA_MASTER_CONVERSATION_ID } from '@shared/waMaster'
import { codexa, hasBridge } from '../lib/api'
import { buildRestored, type TimelineTask } from '../lib/restoreTimeline'
import {
  createInitialStreamState,
  reduceAgentEvent,
  reduceMigratedSession,
  type AgentStreamState
} from '../lib/agentStreamReducer'
import {
  SessionStreamCache,
  WA_MASTER_CACHE_KEY,
  cacheKeyForEvent,
  isWaMasterConversationId,
  mergeRestoredWithLive
} from '../lib/sessionStreamCache'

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

// =============================================================================
// Module-level shared live cache & bridge multiplexer
// =============================================================================
// Keeping ONE bridge subscription at module scope ensures:
//   1. Background sessions and subagents NEVER drop live `agent:event` deltas
//      when the user switches tabs, sessions, or workspaces.
//   2. Switching back into a running session immediately displays its fresh
//      running state + in-flight tokens/tool calls with zero delay or flicker.
//   3. Multiple mounted hooks share one IPC listener instead of N duplicate
//      reducers running on every streamed token.

const globalCache = new SessionStreamCache()
const globalRunningSessions = new Set<string>()
let globalStatuses: Record<string, SessionStatus> = {}
const globalWorkspaceSession: Partial<Record<WorkspaceId, string>> = {}

type EventListener = (e: AgentEvent, cacheKey: string | null, cachedState: AgentStreamState | null) => void
type StatusListener = (statuses: Record<string, SessionStatus>) => void
type DeletedListener = (sessionId: string) => void

const eventListeners = new Set<EventListener>()
const statusListeners = new Set<StatusListener>()
const deletedListeners = new Set<DeletedListener>()

let bridgeWired = false

function ensureBridgeSubscribed(): void {
  if (bridgeWired || !hasBridge) return
  bridgeWired = true

  codexa.onAgentEvent((e) => {
    if (e.type === 'session_status') {
      globalStatuses = {
        ...globalStatuses,
        [e.workspace]: {
          workspace: e.workspace,
          status: e.status,
          ...(e.title !== undefined ? { title: e.title } : {}),
          ...(e.toolCount !== undefined ? { toolCount: e.toolCount } : {})
        }
      }
      for (const fn of statusListeners) fn(globalStatuses)
      return
    }

    if (
      e.type === 'frame' ||
      e.type === 'artifact_open' ||
      e.type === 'artifact_delta' ||
      e.type === 'artifact_close'
    ) {
      return
    }

    const folded = globalCache.applyEvent(e)
    const key = folded?.key ?? cacheKeyForEvent(e)

    if (key) {
      if (e.type === 'started' && !e.hidden) {
        globalRunningSessions.add(key)
      } else if (e.type === 'done' || e.type === 'error') {
        if (!globalCache.hasRunningTask(key)) globalRunningSessions.delete(key)
      }
    }

    if (folded?.skipped) return
    for (const fn of eventListeners) {
      fn(e, key, folded?.state ?? null)
    }
  })

  codexa.onSessionDeleted((sessionId) => {
    globalCache.delete(sessionId)
    globalRunningSessions.delete(sessionId)
    for (const ws of Object.keys(globalWorkspaceSession) as WorkspaceId[]) {
      if (globalWorkspaceSession[ws] === sessionId) delete globalWorkspaceSession[ws]
    }
    for (const fn of deletedListeners) fn(sessionId)
  })

  // Seed authoritative running state from backend once on boot.
  if (typeof codexa.listSessionState === 'function') {
    void codexa
      .listSessionState()
      .then((list) => {
        for (const entry of list) {
          if (entry.status === 'running' && entry.sessionId) {
            globalRunningSessions.add(entry.sessionId)
          }
          if (entry.workspace && entry.sessionId && !globalWorkspaceSession[entry.workspace]) {
            globalWorkspaceSession[entry.workspace] = entry.sessionId
          }
        }
      })
      .catch(() => undefined)
  }
}

/** True for high-frequency token streaming events that should coalesce per rAF. */
function isCoalesceableDelta(e: AgentEvent): boolean {
  return e.type === 'text_delta' || e.type === 'thought'
}

export function useAgentStream(scope?: WorkspaceId, opts?: AgentStreamOptions) {
  ensureBridgeSubscribed()

  const pinned = opts !== undefined
  const initialSessionId = pinned
    ? (opts.sessionId ?? null)
    : (scope ? (globalWorkspaceSession[scope] ?? null) : null)

  const [stream, setStream] = useState<AgentStreamState>(() => {
    if (initialSessionId) {
      const cached = globalCache.get(initialSessionId)
      if (cached) return cached
    }
    if (!pinned && scope === 'whatsapp') {
      const cachedMaster = globalCache.get(WA_MASTER_CACHE_KEY)
      if (cachedMaster) return cachedMaster
    }
    return createInitialStreamState()
  })
  const [statuses, setStatuses] = useState<Record<string, SessionStatus>>(() => globalStatuses)
  const [shownSessionIdState, setShownSessionIdState] = useState<string | null>(initialSessionId)

  const restoreSeq = useRef(0)
  // taskIds currently flagged hidden (used only for unscoped/no-sessionId fallback events).
  const hiddenTasks = useRef<Set<string>>(new Set())
  const shownSessionId = useRef<string | null>(initialSessionId)
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned

  // rAF coalescing for rapid streaming deltas so React commits at most once per
  // display frame (~60fps) instead of hundreds of times per second.
  const pendingStateRef = useRef<AgentStreamState | null>(null)
  const rafIdRef = useRef<number | null>(null)

  const cancelPendingFrame = useCallback(() => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    pendingStateRef.current = null
  }, [])

  const commitImmediate = useCallback(
    (next: AgentStreamState) => {
      cancelPendingFrame()
      setStream(next)
    },
    [cancelPendingFrame]
  )

  const scheduleCommit = useCallback((next: AgentStreamState) => {
    pendingStateRef.current = next
    if (rafIdRef.current !== null) return
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null
      const latest = pendingStateRef.current
      pendingStateRef.current = null
      if (latest) setStream(latest)
    })
  }, [])

  useEffect(() => cancelPendingFrame, [cancelPendingFrame])

  const setShownSession = useCallback((id: string | null) => {
    shownSessionId.current = id
    setShownSessionIdState((prev) => (prev === id ? prev : id))
  }, [])

  // Subscribe to shared statuses map.
  useEffect(() => {
    if (!hasBridge) return
    const onStatus: StatusListener = (next) => setStatuses(next)
    statusListeners.add(onStatus)
    setStatuses(globalStatuses)
    return () => {
      statusListeners.delete(onStatus)
    }
  }, [])

  // Pinned mode (e.g., SubagentDrillIn): hydrate immediately from live cache
  // while loading the persisted transcript, then merge without losing running state.
  useEffect(() => {
    if (!opts || !hasBridge) return
    const id = opts.sessionId
    setShownSession(id)
    if (!id) {
      commitImmediate(createInitialStreamState())
      return
    }
    const cached = globalCache.get(id)
    if (cached) {
      commitImmediate(cached)
    } else {
      commitImmediate(createInitialStreamState())
    }
    let alive = true
    void codexa
      .getSessionMessages(id)
      .then((messages) => {
        if (!alive) return
        const ws = parseSessionWorkspace(id) ?? scope ?? 'assistant'
        const restored = buildRestored(messages as SessionMessage[], ws, () => `r${++restoreSeq.current}`)
        const isBackendRunning = globalRunningSessions.has(id) || globalCache.hasRunningTask(id)
        const merged = globalCache.mergeRestored(id, restored, { isBackendRunning })
        commitImmediate(merged)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
    // Keyed on the id, not the options object (callers pass a fresh literal each render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opts?.sessionId, scope, setShownSession, commitImmediate])

  // Restore: when a session's history arrives, merge durable SQLite turns with
  // any live cached state so switching sessions NEVER loses an active run or
  // in-flight streaming tokens.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionHistory((sessionId, messages, reason) => {
      if (pinnedRef.current) return
      const ws = parseSessionWorkspace(sessionId)
      if (scope && ws !== scope) return
      if (!ws) return

      if (reason === 'revert') {
        // An explicit revert makes the emitted transcript authoritative. The
        // normal restore path MERGES SQLite rows with the live cache to keep
        // in-flight tokens — here that merge would re-append the very turns the
        // user just reverted, so the timeline must be replaced outright.
        globalRunningSessions.delete(sessionId)
        globalWorkspaceSession[ws] = sessionId
        setShownSession(sessionId)
        const restored = buildRestored(messages as SessionMessage[], ws, () => `r${++restoreSeq.current}`)
        commitImmediate(globalCache.replaceWithRestored(sessionId, restored))
        return
      }

      if (ws === 'whatsapp') {
        const isMaster = sessionId === WA_MASTER_CONVERSATION_ID || sessionId.startsWith('ws:wa-master-')
        const restored = buildRestored(
          messages as SessionMessage[],
          ws,
          () => `r${++restoreSeq.current}`,
          isMaster ? WA_MASTER_CONVERSATION_ID : undefined
        )
        const liveKey = isMaster ? WA_MASTER_CACHE_KEY : sessionId
        const isBackendRunning = globalRunningSessions.has(liveKey) || globalCache.hasRunningTask(liveKey)
        const mergedSlice = globalCache.mergeRestored(liveKey, restored, { isBackendRunning })
        setStream((prev) => ({
          ...prev,
          nextSeq: Math.max(prev.nextSeq, mergedSlice.nextSeq),
          tasks: isMaster
            ? [...prev.tasks.filter((t) => t.conversationId !== WA_MASTER_CONVERSATION_ID), ...mergedSlice.tasks]
            : [...prev.tasks.filter((t) => t.conversationId === WA_MASTER_CONVERSATION_ID), ...mergedSlice.tasks]
        }))
        return
      }

      globalWorkspaceSession[ws] = sessionId
      setShownSession(sessionId)
      const restored = buildRestored(messages as SessionMessage[], ws, () => `r${++restoreSeq.current}`)
      const isBackendRunning = globalRunningSessions.has(sessionId) || globalCache.hasRunningTask(sessionId)
      const merged = globalCache.mergeRestored(sessionId, restored, { isBackendRunning })
      commitImmediate(merged)
    })
  }, [scope, setShownSession, commitImmediate])

  // Keep running-state awareness fresh on mount for this workspace so returning
  // to a workspace whose session is mid-run reflects `running` immediately.
  useEffect(() => {
    if (!hasBridge || pinned || typeof codexa.listSessionState !== 'function') return
    let alive = true
    void codexa
      .listSessionState()
      .then((list) => {
        if (!alive) return
        for (const entry of list) {
          if (!entry.sessionId) continue
          if (entry.status === 'running') {
            globalRunningSessions.add(entry.sessionId)
          } else if (!globalCache.hasRunningTask(entry.sessionId)) {
            globalRunningSessions.delete(entry.sessionId)
          }
          if (scope && entry.workspace === scope) {
            if (!shownSessionId.current) {
              globalWorkspaceSession[scope] = entry.sessionId
              setShownSession(entry.sessionId)
              const cached = globalCache.get(entry.sessionId)
              if (cached) {
                commitImmediate(
                  entry.status === 'running'
                    ? mergeRestoredWithLive(cached.tasks, cached, { isBackendRunning: true })
                    : cached
                )
              }
            } else if (shownSessionId.current === entry.sessionId && entry.status === 'running') {
              const cached = globalCache.get(entry.sessionId)
              if (cached && !cached.tasks.some((t) => t.status === 'running') && cached.tasks.length > 0) {
                const updated = mergeRestoredWithLive(cached.tasks, cached, { isBackendRunning: true })
                globalCache.set(entry.sessionId, updated)
                commitImmediate(updated)
              }
            }
          }
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [scope, pinned, setShownSession, commitImmediate])

  // A brand-new session for this workspace becomes the shown session.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSessionCreated((sessionId) => {
      if (pinnedRef.current) return
      const ws = parseSessionWorkspace(sessionId)
      if (scope && ws !== scope) return
      if (ws) globalWorkspaceSession[ws] = sessionId
      setShownSession(sessionId)
    })
  }, [scope, setShownSession])

  // Real-time delete: if the session currently on screen is deleted, clear its transcript immediately.
  useEffect(() => {
    if (!hasBridge) return
    const onDeleted: DeletedListener = (sessionId) => {
      if (pinnedRef.current) return
      if (scope && parseSessionWorkspace(sessionId) !== scope) return
      if (!shownSessionId.current || sessionId !== shownSessionId.current) return
      hiddenTasks.current.clear()
      setShownSession(null)
      commitImmediate(createInitialStreamState())
    }
    deletedListeners.add(onDeleted)
    return () => {
      deletedListeners.delete(onDeleted)
    }
  }, [scope, setShownSession, commitImmediate])

  // Subscribe to live multiplexed events for the currently displayed session.
  useEffect(() => {
    if (!hasBridge) return

    const onEvent: EventListener = (e, cacheKey, cachedState) => {
      if (scope && e.workspace !== scope) return

      const isWaMasterEvent =
        e.workspace === 'whatsapp' && 'conversationId' in e && isWaMasterConversationId(e.conversationId)
      const admitted = pinnedRef.current
        ? e.sessionId !== undefined && e.sessionId === shownSessionId.current
        : isWaMasterEvent || agentEventIsForShownSession(e.sessionId, shownSessionId.current)
      if (!admitted) return

      // If this event carries a sessionId and we hadn't latched one yet (e.g.
      // first message in a brand-new workspace view), adopt it immediately.
      if (!pinnedRef.current && !isWaMasterEvent && e.sessionId && !shownSessionId.current) {
        const ws = parseSessionWorkspace(e.sessionId)
        if (ws) globalWorkspaceSession[ws] = e.sessionId
        setShownSession(e.sessionId)
      }

      // WhatsApp mixes regular chat tasks and Master console tasks in one
      // workspace stream, so fold directly into React state for whatsapp scope.
      if (scope === 'whatsapp' || isWaMasterEvent) {
        if (e.type === 'migrated_session') {
          setStream((prev) => reduceMigratedSession(prev, e))
          return
        }
        setStream((prev) => {
          const next = reduceAgentEvent(prev, e)
          if (!('conversationId' in e) || !e.conversationId || !('taskId' in e)) return next
          const idx = next.tasks.findIndex((t) => t.taskId === e.taskId)
          if (idx < 0) return next
          const existing = next.tasks[idx]
          if (!existing || existing.conversationId === e.conversationId) return next
          const task: TimelineTask = { ...existing }
          if (e.conversationId) task.conversationId = e.conversationId
          const tasks = [...next.tasks]
          tasks[idx] = task
          return { ...next, tasks }
        })
        return
      }

      // For every session-keyed event, use the authoritative state already
      // folded into `globalCache` — with rAF coalescing on rapid text/thought deltas.
      if (cacheKey && cachedState) {
        if (isCoalesceableDelta(e)) {
          scheduleCommit(cachedState)
        } else {
          commitImmediate(cachedState)
        }
        return
      }

      // Fallback for legacy events without a sessionId.
      if (e.type === 'migrated_session') {
        setStream((prev) => reduceMigratedSession(prev, e))
        return
      }
      if (e.type === 'started' && e.hidden) {
        hiddenTasks.current.add(e.taskId)
        return
      }
      if ('taskId' in e && typeof e.taskId === 'string' && hiddenTasks.current.has(e.taskId)) {
        if (e.type === 'done' || e.type === 'error') hiddenTasks.current.delete(e.taskId)
        return
      }
      setStream((prev) => reduceAgentEvent(prev, e))
    }

    eventListeners.add(onEvent)
    return () => {
      eventListeners.delete(onEvent)
    }
  }, [scope, setShownSession, commitImmediate, scheduleCommit])

  // Stable identity: consumers key effects/callbacks on `clear` (Dashboard, CodeWorkspace).
  const clear = useCallback(() => {
    hiddenTasks.current.clear()
    cancelPendingFrame()
    setStream((prev) => createInitialStreamState([], prev.nextSeq))
  }, [cancelPendingFrame])

  return {
    tasks: stream.tasks as TimelineTask[],
    statuses,
    clear,
    turnOffset: stream.droppedTurns,
    /**
     * The id of the session whose transcript is currently on screen.
     * Reactive state so scroll hooks (`useStickToBottom`) and session tabs
     * immediately observe every session switch.
     */
    shownSessionId: shownSessionIdState
  }
}
