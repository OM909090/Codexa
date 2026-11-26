/**
 * Pure scroll-intent helpers for auto-sticking chat/agent streams to the bottom.
 *
 * Separating intent from React DOM effects keeps the scroll behavior predictable
 * and unit-testable:
 *   - Entering/switching any session ALWAYS pins to the latest bottom content.
 *   - Streaming growth (even a single tall tool card > threshold px) stays pinned
 *     as long as the user has NOT manually scrolled up.
 *   - Manually scrolling UP detaches immediately so the user can read freely
 *     without the app fighting them back down.
 *   - Scrolling back near the bottom re-attaches automatically.
 */

export const DEFAULT_STICK_THRESHOLD_PX = 80
export const MANUAL_UP_DELTA_PX = 2
export const BOTTOM_TOLERANCE_PX = 16

export interface ScrollMetrics {
  scrollHeight: number
  scrollTop: number
  clientHeight: number
}

export interface ScrollIntentInput extends ScrollMetrics {
  prevScrollTop: number
  wasPinned: boolean
  threshold?: number
}

/** Remaining pixels below the current viewport bottom (clamped to >= 0). */
export function computeDistanceFromBottom({ scrollHeight, scrollTop, clientHeight }: ScrollMetrics): number {
  const raw = scrollHeight - scrollTop - clientHeight
  return Number.isFinite(raw) ? Math.max(0, raw) : 0
}

/** True when the viewport is already within `threshold` px of the bottom edge. */
export function isNearBottom(metrics: ScrollMetrics, threshold = DEFAULT_STICK_THRESHOLD_PX): boolean {
  return computeDistanceFromBottom(metrics) <= threshold
}

/**
 * Determine the next pinned state when a user-driven `scroll` event fires.
 *
 * Rules:
 *   1. If scrollTop moved UP by more than a sub-pixel jitter (`MANUAL_UP_DELTA_PX`)
 *      and the viewport is no longer right at the bottom, detach immediately so
 *      the user can freely inspect older messages.
 *   2. If the viewport is back within `threshold` px of the bottom, re-attach.
 *   3. Otherwise keep `wasPinned` unchanged (e.g., programmatic growth or minor
 *      layout reflows while still scrolled up).
 */
export function nextPinnedStateOnScroll(input: ScrollIntentInput): boolean {
  const threshold = input.threshold ?? DEFAULT_STICK_THRESHOLD_PX
  const distance = computeDistanceFromBottom(input)
  const movedUp = input.scrollTop < input.prevScrollTop - MANUAL_UP_DELTA_PX

  if (movedUp && distance > BOTTOM_TOLERANCE_PX) {
    return false
  }
  if (distance <= threshold) {
    return true
  }
  return input.wasPinned
}
