import type { AgentEvent } from '@shared/types'
import { WA_MASTER_CONVERSATION_ID } from '@shared/waMaster'
import type { TimelineTask } from './restoreTimeline'
import {
  createInitialStreamState,
  reduceAgentEvent,
  reduceMigratedSession,
  type AgentStreamState
} from './agentStreamReducer'

/**
 * Per-session live stream cache + pure merge logic.
 *
 * WHY THIS EXISTS:
 * Previously, `useAgentStream` dropped every `agent:event` whose `sessionId`
 * did not match the currently displayed session, and `onSessionHistory` wiped
 * in-memory state with SQLite rows whose `status` was hardcoded to `'done'`.
 * Switching away from a running session (or subagent) and back again either
 * lost in-flight tokens/tool calls or showed an idle UI until the next delta
 * arrived.
 *
 * With this bounded module-level cache:
 *   1. Every live `agent:event` is folded into its session bucket regardless of
 *      which workspace, session tab, or subagent the user is currently viewing.
 *   2. Switching into any session immediately shows fresh live state (including
 *      `status: 'running'`, streamed text, thinking, and pending tools).
 *   3. When persisted SQLite history arrives, `mergeRestoredWithLive` combines
 *      durable history with in-flight live state without duplicates or flicker.
 */

export const MAX_CACHED_SESSIONS = 24
export const WA_MASTER_CACHE_KEY = `wa:${WA_MASTER_CONVERSATION_ID}`

export interface MergeRestoredOptions {
  /** Authoritative running flag from `listSessionState` / backend status. */
  isBackendRunning?: boolean
  /** Minimum nextSeq floor to keep freshly allocated live item ids monotonic. */
  nextSeq?: number
}

function taskPromptKey(t: TimelineTask): string {
  const raw = (t.userText ?? t.title ?? '').trim()
  return raw
}

function isSyntheticRestoreId(taskId: string): boolean {
  return /^r\d+$/.test(taskId) || taskId.startsWith('wa-m-')
}

/**
 * Rebuild a session's stream state from a transcript that is now AUTHORITATIVE —
 * the revert path. Unlike `mergeRestoredWithLive`, this deliberately drops every
 * live task not present in the restored prefix: those are the turns the user just
 * reverted, and keeping them would put the prompt straight back on screen.
 * `nextSeq` is preserved so live ids allocated after the revert stay monotonic.
 */
export function restoredOnlyState(restored: TimelineTask[], nextSeq = 0): AgentStreamState {
  return { tasks: restored.map((t) => ({ ...t })), nextSeq, droppedTurns: 0 }
}

/**
 * Pure merge of persisted SQLite tasks with in-memory live cached tasks.
 *
 * Guarantees:
 * - Never loses older persisted history when live cache only holds recent turns.
 * - Never downgrades an active `status: 'running'` live task to `'done'` when
 *   a persisted snapshot lands.
 * - Never duplicates a turn that exists in both persisted history (possibly with
 *   a synthetic `r1` id) and the live cache.
 * - If the backend reports the session is currently running and the live cache
 *   hasn't seen events yet (e.g. started before mount), preserves running UI state
 *   on the latest task immediately with zero delay.
 */
export function mergeRestoredWithLive(
  restored: TimelineTask[],
  live: AgentStreamState | undefined,
  opts?: MergeRestoredOptions
): AgentStreamState {
  const nextSeq = Math.max(opts?.nextSeq ?? 0, live?.nextSeq ?? 0)
  const liveTasks = live?.tasks ?? []

  if (liveTasks.length === 0) {
    const tasks = restored.map((t) => ({ ...t }))
    if (opts?.isBackendRunning && tasks.length > 0 && !tasks.some((t) => t.status === 'running')) {
      const lastIdx = tasks.length - 1
      tasks[lastIdx] = { ...tasks[lastIdx]!, status: 'running' }
    }
    return { tasks, nextSeq, droppedTurns: 0 }
  }

  if (restored.length === 0) {
    const tasks = liveTasks.map((t) => ({ ...t }))
    if (opts?.isBackendRunning && tasks.length > 0 && !tasks.some((t) => t.status === 'running')) {
      const lastIdx = tasks.length - 1
      tasks[lastIdx] = { ...tasks[lastIdx]!, status: 'running' }
    }
    return { tasks, nextSeq, droppedTurns: live?.droppedTurns ?? 0 }
  }

  const liveById = new Map<string, TimelineTask>()
  for (const lt of liveTasks) liveById.set(lt.taskId, lt)

  const matchedLiveIds = new Set<string>()
  const merged: TimelineTask[] = restored.map((rt) => {
    const lt = liveById.get(rt.taskId)
    if (!lt) return rt
    matchedLiveIds.add(lt.taskId)
    // Running live state ALWAYS wins over persisted snapshot.
    // Even if finished, prefer whichever copy has more rendered items/content.
    if (lt.status === 'running') return lt
    if (lt.items.length > rt.items.length) return lt
    if (lt.items.length === rt.items.length && (lt.doneReason || lt.todos?.length)) return lt
    return rt
  })

  // Append unmatched live tasks, avoiding duplicate trailing turn when SQLite
  // stored the user prompt without the live taskId yet (synthetic `rN` id).
  for (const lt of liveTasks) {
    if (matchedLiveIds.has(lt.taskId)) continue
    const last = merged[merged.length - 1]
    const ltKey = taskPromptKey(lt)
    if (
      last &&
      isSyntheticRestoreId(last.taskId) &&
      ltKey.length > 0 &&
      taskPromptKey(last) === ltKey
    ) {
      merged[merged.length - 1] =
        lt.status === 'running' || lt.items.length >= last.items.length ? lt : last
      continue
    }
    merged.push(lt)
  }

  if (opts?.isBackendRunning && merged.length > 0 && !merged.some((t) => t.status === 'running')) {
    const lastIdx = merged.length - 1
    merged[lastIdx] = { ...merged[lastIdx]!, status: 'running' }
  }

  return { tasks: merged, nextSeq, droppedTurns: 0 }
}

export function isWaMasterConversationId(conversationId: unknown): boolean {
  return (
    typeof conversationId === 'string' &&
    (conversationId === WA_MASTER_CONVERSATION_ID ||
      conversationId.startsWith(`${WA_MASTER_CONVERSATION_ID}:`))
  )
}

/** Resolve the cache key for an incoming AgentEvent, or null if unscoped. */
export function cacheKeyForEvent(e: AgentEvent): string | null {
  if (
    e.type === 'session_status' ||
    e.type === 'frame' ||
    e.type === 'artifact_open' ||
    e.type === 'artifact_delta' ||
    e.type === 'artifact_close'
  ) {
    return null
  }
  if (e.workspace === 'whatsapp' && 'conversationId' in e && isWaMasterConversationId(e.conversationId)) {
    return WA_MASTER_CACHE_KEY
  }
  return e.sessionId ?? null
}

/**
 * Bounded per-session live event store.
 * Keeps in-flight streaming tasks alive in memory while the user switches
 * between sessions, workspaces, or subagent drill-ins.
 */
export class SessionStreamCache {
  private readonly entries = new Map<string, AgentStreamState>()
  private readonly hiddenTasks = new Map<string, Set<string>>()
  private readonly maxSessions: number

  constructor(maxSessions = MAX_CACHED_SESSIONS) {
    this.maxSessions = maxSessions
  }

  get(sessionId: string): AgentStreamState | undefined {
    const hit = this.entries.get(sessionId)
    if (!hit) return undefined
    // Touch for LRU order
    this.entries.delete(sessionId)
    this.entries.set(sessionId, hit)
    return hit
  }

  hasRunningTask(sessionId: string): boolean {
    const hit = this.entries.get(sessionId)
    return Boolean(hit?.tasks.some((t) => t.status === 'running'))
  }

  set(sessionId: string, state: AgentStreamState): void {
    this.entries.delete(sessionId)
    this.entries.set(sessionId, state)
    this.evictIfNeeded()
  }

  delete(sessionId: string): void {
    this.entries.delete(sessionId)
    this.hiddenTasks.delete(sessionId)
  }

  clearAll(): void {
    this.entries.clear()
    this.hiddenTasks.clear()
  }

  /** Fold a live event into its session bucket and return the updated state + key. */
  applyEvent(e: AgentEvent): { key: string; state: AgentStreamState; skipped?: boolean } | null {
    const key = cacheKeyForEvent(e)
    if (!key) return null

    if (e.type === 'migrated_session') {
      const prev = this.entries.get(key) ?? createInitialStreamState()
      const next = reduceMigratedSession(prev, e)
      this.set(key, next)
      return { key, state: next }
    }

    let hidden = this.hiddenTasks.get(key)
    if (e.type === 'started' && e.hidden) {
      if (!hidden) {
        hidden = new Set()
        this.hiddenTasks.set(key, hidden)
      }
      hidden.add(e.taskId)
      return { key, state: this.entries.get(key) ?? createInitialStreamState(), skipped: true }
    }
    if ('taskId' in e && typeof e.taskId === 'string' && hidden?.has(e.taskId)) {
      if (e.type === 'done' || e.type === 'error') hidden.delete(e.taskId)
      return { key, state: this.entries.get(key) ?? createInitialStreamState(), skipped: true }
    }

    const prev = this.entries.get(key) ?? createInitialStreamState()
    const next = reduceAgentEvent(prev, e)
    this.set(key, next)
    return { key, state: next }
  }

  /** Merge restored SQLite tasks with any live cached state and store the result. */
  mergeRestored(
    sessionId: string,
    restored: TimelineTask[],
    opts?: MergeRestoredOptions
  ): AgentStreamState {
    const live = this.entries.get(sessionId)
    const merged = mergeRestoredWithLive(restored, live, opts)
    this.set(sessionId, merged)
    return merged
  }

  /** Replace a session's cache with a reverted transcript (no live-task merge). */
  replaceWithRestored(sessionId: string, restored: TimelineTask[]): AgentStreamState {
    const nextSeq = this.entries.get(sessionId)?.nextSeq ?? 0
    const next = restoredOnlyState(restored, nextSeq)
    this.entries.delete(sessionId)
    this.hiddenTasks.delete(sessionId)
    this.set(sessionId, next)
    return next
  }

  private evictIfNeeded(): void {
    if (this.entries.size <= this.maxSessions) return
    // Prefer evicting the oldest IDLE session so we never drop an active run.
    for (const [key, state] of this.entries) {
      if (this.entries.size <= this.maxSessions) break
      if (!state.tasks.some((t) => t.status === 'running')) {
        this.entries.delete(key)
        this.hiddenTasks.delete(key)
      }
    }
    // Hard cap fallback if all cached sessions are somehow running.
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
      this.hiddenTasks.delete(oldest)
    }
  }
}
