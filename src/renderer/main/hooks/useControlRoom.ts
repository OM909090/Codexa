import { useCallback, useEffect, useState } from 'react'
import type { AgentCommRecord, ReportedIssue } from '@shared/types'
import type { Episode, ScheduleRunInfo, ScheduleWakeInfo, UsageStats } from '@shared/ipc'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'

/**
 * The Control Room's aggregated data.
 *
 * Everything here except `issues` reuses a getter that ALREADY existed — the
 * relay graph (`listAgentComm`) and the token/model usage stats
 * (`getUsageStats`). Errors + failure counters come from `useDiagnostics`
 * separately (the Control Room view composes both hooks), so this hook does not
 * duplicate them. The one genuinely new signal is `issues` — the agent
 * self-reports fed by the `report_issue` tool.
 */
export interface ControlRoomData {
  /** Agent-reported issues (`report_issue`), newest first. */
  issues: ReportedIssue[]
  /** Recent inter-agent relay exchanges (the agent-network graph). */
  relays: AgentCommRecord[]
  /** Cross-workspace token/model/cost stats, or null until first load. */
  usage: UsageStats | null
  /** Pending scheduled wakes (who scheduled what, where, when, run counts). */
  schedules: ScheduleWakeInfo[]
  /** Schedule run ledger (what fired, where it ran, what came out). */
  scheduleRuns: ScheduleRunInfo[]
  /** General agent runs (episodes): every substantive task with its prompt, output, duration. */
  episodes: Episode[]
  /**
   * Which sources FAILED to load. Without this the view cannot tell "loaded, and
   * there is nothing to report" from "we have no idea" — each fetch below just
   * swallowed its error and left the state at its initial empty value, so a total
   * backend failure rendered a confident "No issues reported", an empty relay
   * graph and zeroed token counters. On a page whose whole purpose is telling the
   * user whether things are healthy, that is the worst possible failure mode.
   */
  failed: { issues: boolean; relays: boolean; usage: boolean; schedules: boolean; episodes: boolean }
  /** True until the first load attempt settles (so empty ≠ "nothing yet"). */
  loading: boolean
}

/**
 * Loads and live-updates the Control Room data.
 *
 * Pull-based with coalesced live refresh, exactly like {@link useDiagnostics}:
 * seed once, then re-pull when a NEW issue is reported (`onIssueReported`), an
 * agent relay changes state (`onAgentComm`), a schedule changes, or an agent
 * task finishes (`done`/`error` — which mints episodes + settles schedule runs)
 * — all already pushed to the renderer, so no polling and no new push channel.
 * A burst collapses into one refetch. `enabled` lets a hidden view hold nothing.
 */
export function useControlRoom(enabled = true): { data: ControlRoomData; refresh: () => void } {
  const [issues, setIssues] = useState<ReportedIssue[]>([])
  const [relays, setRelays] = useState<AgentCommRecord[]>([])
  const [usage, setUsage] = useState<UsageStats | null>(null)
  const [schedules, setSchedules] = useState<ScheduleWakeInfo[]>([])
  const [scheduleRuns, setScheduleRuns] = useState<ScheduleRunInfo[]>([])
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [failed, setFailed] = useState({ issues: false, relays: false, usage: false, schedules: false, episodes: false })
  const [loading, setLoading] = useState(true)

  const load = useCallback((alive: () => boolean): void => {
    if (!hasBridge) {
      // No bridge = nothing is known, which is a FAILURE to report, not an
      // all-clear. Previously this returned silently and left the view showing
      // its empty states as though it had checked.
      setFailed({ issues: true, relays: true, usage: true, schedules: true, episodes: true })
      setLoading(false)
      return
    }
    setLoading(true)
    // Each source is marked failed/recovered independently, so one broken getter
    // does not make the other two look broken (or vice versa).
    const settle = (key: 'issues' | 'relays' | 'usage' | 'schedules' | 'episodes', ok: boolean): void => {
      if (alive()) setFailed((f) => (f[key] === !ok ? f : { ...f, [key]: !ok }))
    }
    // Defensive: `getReportedIssues` / `onIssueReported` are newer additions, so a
    // renderer running against an OLDER preload (stale dev HMR reload or version
    // skew) would not have them. An undefined call throws synchronously from the
    // effect and takes the WHOLE Control Room view down via the error boundary —
    // so guard it and report the source as unavailable rather than as empty.
    const issuesP =
      typeof codexa.getReportedIssues === 'function'
        ? codexa
            .getReportedIssues()
            .then((r) => {
              if (alive()) setIssues(r)
              settle('issues', true)
            })
            .catch((err) => {
              swallow(err, 'ui.controlroom_issues_failed', {}, 'warn')
              settle('issues', false)
            })
        : Promise.resolve(settle('issues', false))
    const relaysP = codexa
      .listAgentComm()
      .then((r) => {
        if (alive()) setRelays(r)
        settle('relays', true)
      })
      .catch((err) => {
        swallow(err, 'ui.controlroom_relays_failed', {}, 'warn')
        settle('relays', false)
      })
    const usageP = codexa
      .getUsageStats()
      .then((r) => {
        if (alive()) setUsage(r)
        settle('usage', true)
      })
      .catch((err) => {
        swallow(err, 'ui.controlroom_usage_failed', {}, 'warn')
        settle('usage', false)
      })
    // Schedules: guarded like issues (newer preload surface). A missing bridge
    // method reports the source unavailable rather than empty.
    const schedulesP =
      typeof codexa.listSchedules === 'function' && typeof codexa.listScheduleRuns === 'function'
        ? Promise.allSettled([codexa.listSchedules(), codexa.listScheduleRuns(100)]).then(([w, r]) => {
            if (!alive()) return
            if (w.status === 'fulfilled') setSchedules(w.value)
            if (r.status === 'fulfilled') setScheduleRuns(r.value)
            settle('schedules', w.status === 'fulfilled' && r.status === 'fulfilled')
          })
        : Promise.resolve(settle('schedules', false))
    // Episodes: the general agent-run trail (every substantive task with its
    // prompt, output, duration). Guarded like schedules — same newer-surface rule.
    const episodesP =
      typeof codexa.listEpisodes === 'function'
        ? codexa
            .listEpisodes(undefined, 100)
            .then((r) => {
              if (alive()) setEpisodes(r)
              settle('episodes', true)
            })
            .catch((err) => {
              swallow(err, 'ui.controlroom_episodes_failed', {}, 'warn')
              settle('episodes', false)
            })
        : Promise.resolve(settle('episodes', false))
    void Promise.allSettled([issuesP, relaysP, usageP, schedulesP, episodesP]).then(() => {
      if (alive()) setLoading(false)
    })
  }, [])

  useEffect(() => {
    if (!enabled || !hasBridge) return
    let alive = true
    const isAlive = (): boolean => alive
    load(isAlive)

    // Re-pull on the signals already pushed for the toast/notification. Coalesced
    // so a retry storm (many issues / relay transitions at once) causes ONE
    // refetch, not N. Agent done/error also mint episodes + settle schedule runs.
    let timer: ReturnType<typeof setTimeout> | undefined
    const bump = (): void => {
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        load(isAlive)
      }, 400)
    }
    const offIssue = typeof codexa.onIssueReported === 'function' ? codexa.onIssueReported(bump) : () => undefined
    const offComm = codexa.onAgentComm(bump)
    const offSched = typeof codexa.onScheduleChanged === 'function' ? codexa.onScheduleChanged(bump) : () => undefined
    const offAgent = typeof codexa.onAgentEvent === 'function'
      ? codexa.onAgentEvent((e) => {
          if (e.type === 'done' || e.type === 'error') bump()
        })
      : () => undefined

    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      offIssue()
      offComm()
      offSched()
      offAgent()
    }
  }, [enabled, load])

  const refresh = useCallback(() => load(() => true), [load])
  return { data: { issues, relays, usage, schedules, scheduleRuns, episodes, failed, loading }, refresh }
}
