import { useEffect, useState, useCallback, useMemo } from 'react'
import type { AgentEvent, IslandState, PlatformId, WorkspaceId } from '@shared/types'
import type { AppEntry, SessionEntry, UsageSummary, SessionStateEntry, SessionMessage } from '@shared/ipc'

export type TaskItem =
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; toolId: string; name: string; input: Record<string, unknown>; result?: string; isError?: boolean; images?: string[]; diff?: { path: string; added: number; removed: number } }

export interface LiveTask {
  id: string
  title: string
  items: TaskItem[]
  status: 'streaming' | 'done' | 'error'
  diffStats?: { added: number; removed: number }
}

/**
 * Subscribe to the streaming agent timeline. Pass a `workspace` to scope the
 * panel to only that workspace's session (the controller is 'assistant'); omit
 * it to see every session (used by the global Dashboard view).
 */
export function useLiveTasks(workspace?: WorkspaceId) {
  const [tasks, setTasks] = useState<LiveTask[]>([])

  useEffect(() => {
    return window.codexa.onAgentEvent((ev: AgentEvent) => {
      if (workspace && 'workspace' in ev && ev.workspace !== workspace) return
      setTasks((prev) => reduce(prev, ev))
    })
  }, [workspace])

  const send = useCallback(async (text: string) => {
    if (!text.trim()) return
    try {
      if (workspace && workspace !== 'assistant') {
        await window.codexa.sendTaskToWorkspace(workspace, text.trim())
      } else {
        await window.codexa.sendTask(text.trim())
      }
    } catch (err) {
      console.error('[renderer] sendTask failed:', err)
    }
  }, [workspace])

  const cancel = useCallback((taskId: string) => {
    void window.codexa.cancelTask(taskId)
  }, [])

  return { tasks, send, cancel }
}

export interface FleetEntry {
  workspace: WorkspaceId
  status: 'idle' | 'running' | 'error'
  title: string
  toolCount: number
}

/**
 * Live fleet overview for the Dashboard: one entry per workspace session,
 * driven by session_status events with a periodic snapshot reconcile.
 */
export function useFleet() {
  const [fleet, setFleet] = useState<Record<string, FleetEntry>>({})

  useEffect(() => {
    let cancelled = false
    const seed = async () => {
      try {
        const state: SessionStateEntry[] = await window.codexa.listSessionState()
        if (cancelled) return
        setFleet((prev) => {
          const next = { ...prev }
          for (const s of state) {
            next[s.workspace] = {
              workspace: s.workspace as WorkspaceId,
              status: s.status,
              title: s.title,
              toolCount: s.toolCount
            }
          }
          return next
        })
      } catch (err) {
        console.error('[renderer] fleet seed failed:', err)
      }
    }
    void seed()

    const off = window.codexa.onAgentEvent((ev: AgentEvent) => {
      if (ev.type !== 'session_status') return
      setFleet((prev) => ({
        ...prev,
        [ev.workspace]: {
          workspace: ev.workspace,
          status: ev.status,
          title: ev.title ?? prev[ev.workspace]?.title ?? '',
          toolCount: ev.toolCount ?? prev[ev.workspace]?.toolCount ?? 0
        }
      }))
    })
    return () => {
      cancelled = true
      off()
    }
  }, [])

  const cancelWorkspace = useCallback((workspace: WorkspaceId) => {
    void window.codexa.cancelWorkspace(workspace)
  }, [])

  const list = Object.values(fleet).filter((f) => f.workspace !== 'assistant')
  return { fleet: list, cancelWorkspace }
}

export function useApps() {
  const [apps, setApps] = useState<AppEntry[]>([])
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async (query?: string) => {
    try {
      setLoading(true)
      const result = await window.codexa.listApps(query)
      setApps(result)
    } catch (err) {
      console.error('[renderer] listApps failed:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  return { apps, loading, refresh }
}

export function useSessions() {
  const [sessions, setSessions] = useState<SessionEntry[]>([])

  const refresh = useCallback(async () => {
    try {
      const result = await window.codexa.listSessions(20)
      setSessions(result)
    } catch (err) {
      console.error('[renderer] listSessions failed:', err)
    }
  }, [])

  useEffect(() => {
    refresh()
    const interval = setInterval(refresh, 30_000)
    // Also refresh when a new session is created.
    const off = window.codexa.onSessionCreated?.(() => refresh())
    return () => {
      clearInterval(interval)
      off?.()
    }
  }, [refresh])

  return { sessions, refresh }
}

/** Session group metadata for the sidebar. */
export interface SessionGroup {
  id: PlatformId
  label: string
  icon: string
  sessions: SessionEntry[]
}

const PLATFORM_GROUPS: { id: PlatformId; label: string; icon: string }[] = [
  { id: 'desktop', label: 'Desktop', icon: '🖥' },
  { id: 'code_editor', label: 'Code Editor', icon: '💻' },
  { id: 'telegram', label: 'Telegram Bot', icon: '🤖' }
]

/**
 * Returns sessions grouped by platform (Desktop, Code Editor, Telegram).
 * Used by the Sidebar to render collapsible session groups.
 */
export function useSessionsGrouped(): SessionGroup[] {
  const { sessions } = useSessions()

  return useMemo(() => {
    const grouped = new Map<PlatformId, SessionEntry[]>()
    for (const s of sessions) {
      const platform = (s.platform ?? 'desktop') as PlatformId
      const arr = grouped.get(platform) ?? []
      arr.push(s)
      grouped.set(platform, arr)
    }
    return PLATFORM_GROUPS.map((g) => ({
      ...g,
      sessions: grouped.get(g.id) ?? []
    }))
  }, [sessions])
}

export function useUsage() {
  const [usage, setUsage] = useState<UsageSummary>({ inputTokens: 0, outputTokens: 0 })

  const refresh = useCallback(async () => {
    try {
      const result = await window.codexa.getUsageTotal()
      setUsage(result)
    } catch (err) {
      console.error('[renderer] getUsageTotal failed:', err)
    }
  }, [])

  useEffect(() => {
    refresh()
    const interval = setInterval(refresh, 30_000)
    return () => clearInterval(interval)
  }, [refresh])

  return { usage, refresh }
}

/**
 * Load a workspace's persisted transcript on mount so the panel shows prior
 * conversation after restart. Also listens for session:history push events
 * when a session is restored.
 */
export function useSessionHistory(workspace?: WorkspaceId): SessionMessage[] {
  const [history, setHistory] = useState<SessionMessage[]>([])

  useEffect(() => {
    if (!workspace) return
    // Initial load from DB.
    void window.codexa.getSessionMessages(`ws:${workspace}`).then(setHistory).catch((err) => {
      console.error('[renderer] load session history failed:', err)
    })
    // Listen for session:history push events (from restoreSession).
    const off = window.codexa.onSessionHistory?.((_sessionId, messages) => {
      setHistory(messages as SessionMessage[])
    })
    return () => { off?.() }
  }, [workspace])

  return history
}

export function useIslandState() {
  const [state, setState] = useState<IslandState | null>(null)
  useEffect(() => window.codexa.onIslandState(setState), [])
  return state
}

function patch(tasks: LiveTask[], id: string, fn: (t: LiveTask) => LiveTask): LiveTask[] {
  return tasks.map((t) => (t.id === id ? fn(t) : t))
}

function reduce(prev: LiveTask[], ev: AgentEvent): LiveTask[] {
  switch (ev.type) {
    case 'started':
      return [{ id: ev.taskId, title: ev.title, items: [], status: 'streaming' }, ...prev]

    case 'thought':
      return patch(prev, ev.taskId, (t) => {
        const items = [...t.items]
        const last = items[items.length - 1]
        if (last && last.kind === 'thinking') items[items.length - 1] = { kind: 'thinking', text: last.text + ev.text }
        else items.push({ kind: 'thinking', text: ev.text })
        return { ...t, items }
      })

    case 'text_delta':
      return patch(prev, ev.taskId, (t) => {
        const items = [...t.items]
        const last = items[items.length - 1]
        if (last && last.kind === 'text') items[items.length - 1] = { kind: 'text', text: last.text + ev.text }
        else items.push({ kind: 'text', text: ev.text })
        return { ...t, items }
      })

    case 'tool_call':
      return patch(prev, ev.taskId, (t) => ({
        ...t,
        items: [...t.items, { kind: 'tool', toolId: ev.toolId, name: ev.name, input: ev.input }]
      }))

    case 'tool_result':
      return patch(prev, ev.taskId, (t) => {
        return {
          ...t,
          items: t.items.map((it) => {
            if (it.kind === 'tool' && it.toolId === ev.toolId) {
              return { ...it, result: ev.result, isError: ev.isError, images: ev.images }
            }
            return it
          }),
        }
      })

    case 'diff':
      return patch(prev, ev.taskId, (t) => {
        const prevStats = t.diffStats ?? { added: 0, removed: 0 }
        return {
          ...t,
          diffStats: { added: prevStats.added + ev.added, removed: prevStats.removed + ev.removed },
          items: t.items.map((it) =>
            it.kind === 'tool' && it.toolId === ev.toolId
              ? { ...it, diff: { path: ev.path, added: ev.added, removed: ev.removed } }
              : it
          )
        }
      })

    case 'error':
      return patch(prev, ev.taskId, (t) => ({
        ...t,
        status: 'error',
        items: [...t.items, { kind: 'text', text: `${ev.message}` }]
      }))

    case 'done':
      return patch(prev, ev.taskId, (t) => ({
        ...t,
        status: t.status === 'error' || ev.reason === 'error' ? 'error' : 'done'
      }))

    default:
      return prev
  }
}
