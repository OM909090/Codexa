import { useEffect, useState } from 'react'
import type { SessionEntry } from '@shared/ipc'
import { parseSessionWorkspace } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/**
 * The SUBAGENT sessions belonging to the workspace's current master session.
 *
 * WHY THIS EXISTS
 * ───────────────
 * A live dispatch already puts a `subagent` row in the master's timeline, and
 * that row is what you click to drill in. But a RESTORED timeline is rebuilt from
 * the session's persisted messages, which contain no live agent events — so after
 * a restart the subagents still existed on disk (session row, transcript, thinking)
 * with nothing anywhere to navigate to them. This hook is the durable list that
 * closes that gap.
 *
 * It resolves the session id ITSELF from the session events rather than taking it
 * as a prop, so the shared `MessageList` can use it without every workspace view
 * having to thread a session id down — the same reason the drill-in lives in
 * `MessageList` in the first place.
 */
export function useSubAgentSessions(workspace?: string): SessionEntry[] {
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [children, setChildren] = useState<SessionEntry[]>([])

  // Track which session this workspace is currently showing. `session:history`
  // fires on every restore (boot, workspace switch, manual reopen) and
  // `session:created` on a new conversation, which together cover every way the
  // active session can change.
  useEffect(() => {
    if (!hasBridge || !workspace) return
    const claim = (id: string): void => {
      if (parseSessionWorkspace(id) !== workspace) return
      setSessionId(id)
    }
    const unsubHistory = codexa.onSessionHistory((id) => claim(id))
    const unsubCreated = codexa.onSessionCreated((id) => claim(id))
    return () => {
      unsubHistory()
      unsubCreated()
    }
  }, [workspace])

  // A new conversation has no subagents yet, so clear immediately rather than
  // briefly showing the previous session's agents under the new one.
  useEffect(() => {
    if (!hasBridge || !sessionId) {
      setChildren([])
      return
    }
    let alive = true
    codexa.listSubAgentSessions(sessionId).then(
      (rows) => {
        if (alive) setChildren(rows)
      },
      (err: unknown) => {
        // Non-fatal: the live timeline rows still work. Counted, not hidden.
        swallow(err, 'ui.subagent_sessions_failed', { sessionId })
      }
    )
    return () => {
      alive = false
    }
  }, [sessionId])

  return children
}
