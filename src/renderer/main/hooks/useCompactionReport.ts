import { useEffect, useRef, useState } from 'react'
import {
  agentEventIsForShownSession,
  parseSessionWorkspace,
  type AgentEvent,
  type CompactionReport,
  type WorkspaceId
} from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'

/** Max compaction reports retained per workspace (newest first). */
const MAX_HISTORY = 12

export interface CompactionReportState {
  /** The most recent compaction report for this workspace, or null. */
  latest: CompactionReport | null
  /** Recent reports, newest-first (bounded), for the expandable history. */
  history: CompactionReport[]
}

/**
 * Tracks context-compaction reports for one workspace.
 *
 * Seeds the latest report from the main-process cache on mount (so a freshly
 * opened dropdown isn't empty after a compaction that already happened), then
 * live-updates from the multiplexed `compaction_report` agent event. A single
 * compaction cycle emits TWICE — once with the deterministic digest (`pending`
 * while the LLM summary is generated) and again when the LLM summary replaces it
 * — so an update with the same `at` timestamp REPLACES the head rather than
 * appending, keeping one row per cycle.
 */
export function useCompactionReport(workspace: WorkspaceId): CompactionReportState {
  const [history, setHistory] = useState<CompactionReport[]>([])
  /**
   * The session whose reports are on screen. The live filter below was
   * `e.workspace !== workspace` only, and the clear below fired on
   * `session:created` only — so on a multi-session workspace the dropdown mixed
   * cycles from every open session, and SWITCHING to an existing session kept the
   * previous one's reports (only "New chat" cleared them). The LLM-summary upgrade
   * matches on `at`, so a foreign cycle could also take the head slot and make a
   * real upgrade look like it never landed.
   */
  const shownSessionId = useRef<string | null>(null)

  // Seed from the cached latest report on mount / workspace change. Reset first
  // so one workspace's reports never linger when switching to another.
  useEffect(() => {
    setHistory([])
    if (!hasBridge) return
    let alive = true
    void codexa
      .getCompactionReport(workspace)
      .then((r) => {
        // Only seed if nothing arrived live in the meantime (don't clobber a
        // fresher event with the cached value).
        if (alive && r) setHistory((prev) => (prev.length === 0 ? [r] : prev))
      })
      .catch((err) => swallow(err, 'ui.compaction_report_seed_failed', {}, 'warn'))
    return () => {
      alive = false
    }
  }, [workspace])

  // Live updates.
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onAgentEvent((e: AgentEvent) => {
      if (e.type !== 'compaction_report' || e.workspace !== workspace) return
      // Session isolation — fails open on an unstamped event / no shown session.
      if (!agentEventIsForShownSession(e.sessionId, shownSessionId.current)) return
      // Strip the transport-only fields (type/taskId/sessionId) back to a
      // CompactionReport, so what is stored matches the persisted shape.
      const { type: _t, taskId: _id, sessionId: _sid, ...report } = e
      void _t
      void _id
      void _sid
      setHistory((prev) => {
        const head = prev[0]
        // Same cycle (same timestamp) → replace the head (deterministic → LLM upgrade).
        if (head && head.at === report.at) return [report, ...prev.slice(1)]
        return [report, ...prev].slice(0, MAX_HISTORY)
      })
    })
    return () => unsub()
  }, [workspace])

  // Follow the session on screen, and drop the previous one's reports whenever it
  // changes. A new session starts with no compactions; SWITCHING to an existing
  // one shows a different conversation, whose cycles are not these. Previously
  // only `session:created` cleared, so a switch left the old session's rows
  // visible. The backend clears its per-workspace cache on `session:created`;
  // this clears the live view, including reports that arrived after the seed.
  useEffect(() => {
    if (!hasBridge) return
    const adopt = (id: string): void => {
      if (parseSessionWorkspace(id) !== workspace) return
      if (shownSessionId.current === id) return
      shownSessionId.current = id
      setHistory([])
      // Seed THIS session's dropdown from its OWN last compaction (session-keyed),
      // not the workspace's most-recent one. The mount seed below is workspace-
      // keyed and now returns null for a multi-session workspace (its reports are
      // cached per session), so this is what fills a restored session's dropdown.
      void codexa
        .getCompactionReport(workspace, id)
        .then((r) => {
          // Only seed if still showing this session and nothing landed live meanwhile.
          if (shownSessionId.current === id && r) setHistory((prev) => (prev.length === 0 ? [r] : prev))
        })
        .catch((err) => swallow(err, 'ui.compaction_report_seed_failed', {}, 'warn'))
    }
    const unsubCreated = codexa.onSessionCreated(adopt)
    const unsubHistory = codexa.onSessionHistory(adopt)
    return () => {
      unsubCreated()
      unsubHistory()
    }
  }, [workspace])

  return { latest: history[0] ?? null, history }
}
