import { useCallback, useEffect, useRef, useState } from 'react'
import type { KnowledgeHealth } from '@shared/ipc'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'

/** Poll cadence while the Knowledge view is visible. */
const POLL_MS = 5_000

/**
 * Live health of the RAG stack (local embedder, Qdrant, LightRAG, ingest
 * progress). Polls while the document is visible, refreshes immediately when the
 * knowledge graph changes, and exposes `retry` — which clears every backoff and
 * runs an ingest pass now. `retry` resolves true/false and never rejects, so a
 * caller can report the outcome without guarding against a rejection.
 */
export function useKnowledgeHealth() {
  const [health, setHealth] = useState<KnowledgeHealth | null>(null)
  const [retrying, setRetrying] = useState(false)
  const alive = useRef(true)

  const load = useCallback(() => {
    if (!hasBridge) return
    void codexa
      .getKnowledgeHealth()
      .then((h) => {
        if (alive.current) setHealth(h)
      })
      .catch((err) => swallow(err, 'ui.knowledge_health_failed'))
  }, [])

  useEffect(() => {
    alive.current = true
    if (!hasBridge) return
    load()
    let timer: ReturnType<typeof setInterval> | null = null
    const start = (): void => {
      if (!timer) timer = setInterval(load, POLL_MS)
    }
    const stop = (): void => {
      if (timer) clearInterval(timer)
      timer = null
    }
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        load()
        start()
      } else {
        stop()
      }
    }
    if (document.visibilityState === 'visible') start()
    document.addEventListener('visibilitychange', onVisibility)
    const unsub = codexa.onKnowledgeChanged(() => load())
    return () => {
      alive.current = false
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
      unsub()
    }
  }, [load])

  const retry = useCallback(async (): Promise<boolean> => {
    if (!hasBridge || !alive.current) return false
    setRetrying(true)
    try {
      const h = await codexa.retryKnowledgeIngest()
      if (alive.current) setHealth(h)
      return true
    } catch (err) {
      swallow(err, 'ui.knowledge_retry_failed', {}, 'warn')
      return false
    } finally {
      if (alive.current) setRetrying(false)
    }
  }, [])

  return { health, retrying, retry, reload: load }
}
