import { useCallback, useEffect, useRef, useState } from 'react'

/** Keeps scroll pinned to bottom while streaming unless the user scrolled up. */
export function useStickToBottom(messageCount: number, tailLength: number, isStreaming: boolean) {
  const containerRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const [stuck, setStuck] = useState(true)
  const rafRef = useRef<number | null>(null)

  const onScrollHandler = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    setStuck(nearBottom)
  }, [])

  useEffect(() => {
    if (!stuck) return
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      const el = containerRef.current
      if (el) {
        el.scrollTop = el.scrollHeight
      } else {
        bottomRef.current?.scrollIntoView({ behavior: 'auto', block: 'end' })
      }
    })
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current)
    }
  }, [messageCount, isStreaming, stuck])

  return { containerRef, bottomRef, onScrollHandler, stuck, scrollToBottom: () => setStuck(true) }
}
