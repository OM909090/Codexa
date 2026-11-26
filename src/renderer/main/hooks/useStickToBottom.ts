import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  DEFAULT_STICK_THRESHOLD_PX,
  nextPinnedStateOnScroll
} from '../lib/stickToBottom'

export interface StickToBottomOptions {
  /**
   * Changes whenever the user enters or switches to a different session, chat,
   * workspace, or subagent. Changing `resetKey` immediately re-pins the stream
   * and snaps to the bottom so the latest agent response is always visible.
   */
  resetKey?: string | number | null
  /** Distance from bottom (px) within which scrolling down re-attaches. */
  threshold?: number
}

/**
 * Intent-driven auto-stick-to-bottom scroll hook.
 *
 * Behavior:
 *  - Entering any session/subagent (or switching `resetKey`) ALWAYS snaps to
 *    the latest messages at the bottom and pins to bottom.
 *  - While pinned, incoming streaming tokens, new tool cards, and async layout
 *    growth (images, markdown tables) automatically stay at the bottom.
 *  - If the user manually scrolls UP (wheel, trackpad, touch, scrollbar drag),
 *    auto-scroll detaches immediately so they can browse earlier turns freely.
 *  - Scrolling back near the bottom re-attaches automatically.
 */
export function useStickToBottom<T>(
  dep: T,
  resetOrOptions?: string | number | null | StickToBottomOptions
) {
  const resetKey =
    typeof resetOrOptions === 'object' && resetOrOptions !== null
      ? resetOrOptions.resetKey
      : resetOrOptions
  const threshold =
    typeof resetOrOptions === 'object' && resetOrOptions !== null && typeof resetOrOptions.threshold === 'number'
      ? resetOrOptions.threshold
      : DEFAULT_STICK_THRESHOLD_PX

  const elRef = useRef<HTMLDivElement | null>(null)
  const pinnedRef = useRef(true)
  const prevScrollTopRef = useRef(0)
  const programmaticRef = useRef(false)
  const rafRef = useRef<number | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)
  const thresholdRef = useRef(threshold)
  thresholdRef.current = threshold

  const snapNow = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    programmaticRef.current = true
    el.scrollTop = el.scrollHeight
    prevScrollTopRef.current = el.scrollTop
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      if (pinnedRef.current && elRef.current === el) {
        el.scrollTop = el.scrollHeight
        prevScrollTopRef.current = el.scrollTop
      }
      // Clear programmatic guard after the browser has dispatched any
      // coalesced scroll event from the assignment above.
      requestAnimationFrame(() => {
        programmaticRef.current = false
      })
    })
  }, [])

  // Callback ref handles conditionally mounted scroll containers (e.g.
  // Dashboard empty→active transition, WhatsApp contact selection) immediately.
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      if (cleanupRef.current) {
        cleanupRef.current()
        cleanupRef.current = null
      }
      elRef.current = node
      if (!node) return

      // Newly mounted container starts pinned at the latest bottom messages.
      pinnedRef.current = true
      prevScrollTopRef.current = node.scrollTop

      const onScroll = () => {
        const curTop = node.scrollTop
        if (programmaticRef.current && curTop >= prevScrollTopRef.current - 2) {
          prevScrollTopRef.current = curTop
          return
        }
        programmaticRef.current = false
        pinnedRef.current = nextPinnedStateOnScroll({
          prevScrollTop: prevScrollTopRef.current,
          scrollTop: curTop,
          scrollHeight: node.scrollHeight,
          clientHeight: node.clientHeight,
          wasPinned: pinnedRef.current,
          threshold: thresholdRef.current
        })
        prevScrollTopRef.current = curTop
      }

      // Immediately honor upward wheel intent even mid-stream before the next
      // scroll frame lands so auto-scroll never fights the user.
      const onWheel = (ev: WheelEvent) => {
        if (ev.deltaY < 0 && node.scrollHeight > node.clientHeight + 4) {
          programmaticRef.current = false
          pinnedRef.current = false
        }
      }

      node.addEventListener('scroll', onScroll, { passive: true })
      node.addEventListener('wheel', onWheel, { passive: true })

      let ro: ResizeObserver | null = null
      let observedChild: Element | null = null
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => {
          if (pinnedRef.current) snapNow(node)
        })
        ro.observe(node)
        if (node.firstElementChild) {
          observedChild = node.firstElementChild
          ro.observe(observedChild)
        }
      }

      // Watch child list swap (e.g. empty placeholder → MessageList) so
      // ResizeObserver always tracks the real content wrapper.
      let mo: MutationObserver | null = null
      if (typeof MutationObserver !== 'undefined' && ro) {
        mo = new MutationObserver(() => {
          const nextChild = node.firstElementChild
          if (nextChild && nextChild !== observedChild) {
            if (observedChild) ro?.unobserve(observedChild)
            observedChild = nextChild
            ro?.observe(nextChild)
          }
          if (pinnedRef.current) snapNow(node)
        })
        mo.observe(node, { childList: true })
      }

      snapNow(node)

      cleanupRef.current = () => {
        node.removeEventListener('scroll', onScroll)
        node.removeEventListener('wheel', onWheel)
        ro?.disconnect()
        mo?.disconnect()
        if (rafRef.current !== null) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
      }
    },
    [snapNow]
  )

  // Session / subagent switch: unconditionally re-pin and jump to the latest bottom.
  useLayoutEffect(() => {
    pinnedRef.current = true
    snapNow(elRef.current)
  }, [resetKey, snapNow])

  // Streaming / message updates: follow bottom while pinned.
  useLayoutEffect(() => {
    if (pinnedRef.current) {
      snapNow(elRef.current)
    }
  }, [dep, snapNow])

  return ref
}
