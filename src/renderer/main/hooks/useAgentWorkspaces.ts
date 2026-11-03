import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentWorkspaceCheckResult,
  AgentWorkspacePromotion,
  AgentWorkspaceReview,
  AgentWorkspaceView
} from '@shared/agentWorkspace'
import { codexa, hasBridge } from '../lib/api'

/**
 * The Agent Workspaces panel's data source.
 *
 * The workspaces are POLLED rather than pushed: a task's state changes when
 * an agent commits, when a check finishes, or when the owner promotes it —
 * and none of those are bus events the renderer could subscribe to today.
 * The poll is deliberately slow (4s) and stops entirely when the panel is not
 * mounted, so an idle app never spends a wake-up on it.
 *
 * The review is fetched ON DEMAND (when the owner opens a task), because it
 * carries the full diff — potentially megabytes — and there is no reason to
 * hold that in memory for every task.
 */
export interface UseAgentWorkspaces {
  /** Every task that has a workspace. */
  workspaces: AgentWorkspaceView[]
  /** True while the list is loading. */
  loading: boolean
  /** The review of the task the owner has open (null when none is open). */
  review: AgentWorkspaceReview | null
  /** The check results of the most recent validation run. */
  checks: AgentWorkspaceCheckResult[] | null
  /** The outcome of the most recent promotion attempt. */
  promotion: AgentWorkspacePromotion | null
  /** True while a check or promotion is running. */
  busy: boolean
  /** Re-fetch the workspace list. */
  refresh: () => Promise<void>
  /** Open a task: fetch its review. */
  open: (taskId: string) => Promise<void>
  /** Close the open task. */
  close: () => void
  /** Run the repository's validation checks against the open task. */
  runChecks: () => Promise<void>
  /** Promote the open task onto a branch. */
  promote: (target?: string) => Promise<void>
  /** Remove a task's worktree. */
  release: (taskId: string, force?: boolean) => Promise<{ ok: boolean; reason?: string }>
}

/** How often the workspace list is refreshed while the panel is open. */
const POLL_MS = 4_000

export function useAgentWorkspaces(): UseAgentWorkspaces {
  /**
   * The request counter for the open/review fetch.
   *
   * `open()` is a real round-trip — the backend runs `git diff`,
   * `git merge-tree` and `git ls-files` — so the owner clicking task A then
   * task B produces two in-flight fetches. Without a guard, whichever
   * resolved LAST won: A's review could land over B's, and the panel would
   * show A's diff under the header the owner believes is B's — and Promote
   * would then act on A.
   */
  const reqRef = useRef(0)
  const [workspaces, setWorkspaces] = useState<AgentWorkspaceView[]>([])
  const [loading, setLoading] = useState(true)
  const [review, setReview] = useState<AgentWorkspaceReview | null>(null)
  const [checks, setChecks] = useState<AgentWorkspaceCheckResult[] | null>(null)
  const [promotion, setPromotion] = useState<AgentWorkspacePromotion | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async (): Promise<void> => {
    if (!hasBridge) {
      setLoading(false)
      return
    }
    try {
      const list = await codexa.listAgentWorkspaces()
      setWorkspaces(Array.isArray(list) ? list : [])
    } catch {
      // A failed refresh keeps the last known list: the panel shows stale
      // state rather than blanking, which would look like "all the work
      // vanished".
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!hasBridge) return
    void refresh()
    const timer = setInterval(() => {
      void refresh()
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const open = useCallback(async (taskId: string): Promise<void> => {
    if (!hasBridge) return
    // Claim this request. A later open()/close() supersedes it.
    const req = ++reqRef.current
    setBusy(true)
    setChecks(null)
    setPromotion(null)
    try {
      const r = await codexa.reviewAgentWorkspace(taskId)
      // A newer request superseded this one — this response is stale and must
      // not overwrite what the owner is looking at now.
      if (req !== reqRef.current) return
      setReview(r)
    } catch {
      if (req !== reqRef.current) return
      setReview(null)
    } finally {
      if (req === reqRef.current) setBusy(false)
    }
  }, [])

  const close = useCallback((): void => {
    // Invalidate any in-flight open(): otherwise closing the review while a
    // fetch is running re-opens it when the fetch lands.
    reqRef.current++
    setReview(null)
    setChecks(null)
    setPromotion(null)
  }, [])

  const runChecks = useCallback(async (): Promise<void> => {
    if (!hasBridge || !review) return
    setBusy(true)
    try {
      const outcome = await codexa.checkAgentWorkspace(review.taskId)
      setChecks(outcome.results ?? [])
      // A failed check BLOCKS the task, so the list must be refreshed to
      // show the new state.
      if (!outcome.ok) await refresh()
    } catch {
      setChecks([])
    } finally {
      setBusy(false)
    }
  }, [review, refresh])

  const promote = useCallback(
    async (target?: string): Promise<void> => {
      if (!hasBridge || !review) return
      setBusy(true)
      try {
        const result = await codexa.promoteAgentWorkspace(review.taskId, target ? { target } : undefined)
        setPromotion(result)
        await refresh()
      } catch (err) {
        setPromotion({ ok: false, reason: err instanceof Error ? err.message : String(err) })
      } finally {
        setBusy(false)
      }
    },
    [review, refresh]
  )

  const release = useCallback(
    async (taskId: string, force?: boolean): Promise<{ ok: boolean; reason?: string }> => {
      if (!hasBridge) return { ok: false, reason: 'No bridge.' }
      try {
        const result = await codexa.releaseAgentWorkspace(taskId, force ? { force: true } : undefined)
        await refresh()
        // The task is gone either way — a failed release means the worktree
        // still holds uncommitted work, but the panel must not keep showing a
        // review for a task the owner has decided to release, with a Release
        // button that will keep failing.
        if (result.ok) {
          reqRef.current++
          setReview((prev) => (prev && prev.taskId === taskId ? null : prev))
          setChecks(null)
          setPromotion(null)
        }
        return result
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }
    },
    [refresh]
  )

  return useMemo(
    () => ({ workspaces, loading, review, checks, promotion, busy, refresh, open, close, runChecks, promote, release }),
    [workspaces, loading, review, checks, promotion, busy, refresh, open, close, runChecks, promote, release]
  )
}
