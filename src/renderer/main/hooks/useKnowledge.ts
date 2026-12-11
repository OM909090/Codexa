import { useCallback, useEffect, useRef, useState } from 'react'
import { swallow } from '@shared/swallow'
import type { KgFilter, KgGraph, KgStats } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'

interface KnowledgeState {
  graph: KgGraph
  stats: KgStats
  loading: boolean
  reindexing: boolean
}

const EMPTY: KgGraph = { nodes: [], edges: [] }
const EMPTY_STATS: KgStats = { nodes: 0, edges: 0, byType: {} }

/**
 * Fetches the knowledge graph for a filter and live-refreshes when the backend
 * emits `knowledge:changed` (extraction/reindex ran). Debounced so a burst of
 * changes triggers a single refetch. Exposes a manual `reindex` action.
 */
export function useKnowledge(filter: KgFilter) {
  const [state, setState] = useState<KnowledgeState>({
    graph: EMPTY,
    stats: EMPTY_STATS,
    loading: true,
    reindexing: false
  })
  // Serialize the filter so the effect only re-runs on a real change.
  const filterKey = JSON.stringify(filter)
  const filterRef = useRef(filter)
  filterRef.current = filter
  // Bumped on every filter change and on unmount. The graph query is slow (it runs
  // a correlated degree subquery), so two loads are routinely in flight at once —
  // and with no guard the SLOWER one wrote last, leaving the view showing results
  // for a filter the user had already moved off. It also set state after unmount.
  const epoch = useRef(0)

  const invalidate = useCallback(() => {
    epoch.current += 1
  }, [])

  const load = useCallback(() => {
    if (!hasBridge) {
      setState((s) => ({ ...s, loading: false }))
      return
    }
    const mine = ++epoch.current
    void codexa
      .getKnowledgeGraph(filterRef.current)
      .then(({ graph, stats }) => {
        if (mine !== epoch.current) return
        setState((s) => ({ ...s, graph, stats, loading: false }))
      })
      .catch((err) => {
        swallow(err, 'ui.knowledge_graph_failed', {}, 'warn')
        if (mine !== epoch.current) return
        setState((s) => ({ ...s, loading: false }))
      })
  }, [])

  useEffect(() => {
    // Invalidate anything still in flight for the PREVIOUS filter.
    invalidate()
    setState((s) => ({ ...s, loading: true }))
    load()
    return invalidate
  }, [filterKey, invalidate, load])

  // Live refresh on graph changes (debounced).
  useEffect(() => {
    if (!hasBridge) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsub = codexa.onKnowledgeChanged(() => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => load(), 400)
    })
    return () => {
      if (timer) clearTimeout(timer)
      unsub()
    }
  }, [load])

  /**
   * Manual reindex. Resolves TRUE on success and FALSE on failure — it does not
   * reject, so no caller has to guard against an unhandled rejection, but a
   * failure is still reportable.
   *
   * It used to resolve `undefined` in BOTH cases, which made the caller's
   * `.catch(() => pushToast('Reindex failed'))` unreachable: every failed reindex
   * showed the green "Knowledge graph reindexed" toast. The user explicitly asked
   * for this action, so it has to be able to say it did not happen.
   */
  const reindex = useCallback(async (): Promise<boolean> => {
    // No bridge = the action genuinely did not run, so report it as a failure
    // rather than as a silent success.
    if (!hasBridge) return false
    setState((s) => ({ ...s, reindexing: true }))
    try {
      await codexa.reindexKnowledge()
      load()
      return true
    } catch (err) {
      // A failed reindex must not become an unhandled rejection, and the `finally`
      // still clears the spinner — but the user EXPLICITLY asked for this, so
      // "nothing happened" is now recorded and counted instead of erased.
      swallow(err, 'ui.knowledge_reindex_failed', {}, 'warn')
      return false
    } finally {
      setState((s) => ({ ...s, reindexing: false }))
    }
  }, [load])

  return { ...state, reload: load, reindex }
}
