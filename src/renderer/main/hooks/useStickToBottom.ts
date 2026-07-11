import { useEffect, useRef } from 'react'

/**
 * Keeps a scroll container pinned to the bottom as new content streams in,
 * unless the user has scrolled up to read earlier messages (within `threshold`
 * px of the bottom counts as "following"). Attach the returned ref to the
 * scrollable element and pass the streaming data as `dep` so it re-checks on
 * every update.
 */
export function useStickToBottom<T>(dep: T, threshold = 160) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < threshold
    if (nearBottom) el.scrollTop = el.scrollHeight
  }, [dep, threshold])
  return ref
}
