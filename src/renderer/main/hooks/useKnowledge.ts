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

  const load = useCallback(() => {
    if (!hasBridge) {
      setState((s) => ({ ...s, loading: false }))
      return
    }
    void codexa
      .getKnowledgeGraph(filterRef.current)
      .then(({ graph, stats }) => setState((s) => ({ ...s, graph, stats, loading: false })))
      .catch(() => setState((s) => ({ ...s, loading: false })))
  }, [])

  useEffect(() => {
    setState((s) => ({ ...s, loading: true }))
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey])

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

  const reindex = useCallback(async () => {
    if (!hasBridge) return
    setState((s) => ({ ...s, reindexing: true }))
    try {
      await codexa.reindexKnowledge()
      load()
    } catch (err) {
      // A failed reindex must not become an unhandled rejection, and the `finally`
      // still clears the spinner — but the user EXPLICITLY asked for this, so
      // "nothing happened" is now recorded and counted instead of erased.
      swallow(err, 'ui.knowledge_reindex_failed', {}, 'warn')
    } finally {
      setState((s) => ({ ...s, reindexing: false }))
    }
  }, [load])

  return { ...state, reload: load, reindex }
}
