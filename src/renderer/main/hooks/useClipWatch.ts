import { useEffect } from 'react'
import { detectClip, formatClipOffender } from '../lib/clipDetect'

/**
 * DEV-ONLY per-view horizontal-clip instrumentation (Requirement 2.28,
 * Domain G — harden+repro; Task 8.1).
 *
 * Enumerates which views clip (`scrollWidth > clientWidth`) at which viewport
 * widths BEFORE any CSS is touched, so Task 8.2 fixes the SPECIFIC offenders
 * rather than guessing. It OBSERVES the shared view container (`#main`, the
 * `.cdx-app__view` grid cell) on mount and on every resize and logs offenders
 * via `console.warn` — the candidate offender list to confirm/refine live is
 * `Composer.css`, `MessageList.css`, `BrowserView.css`, `Sidebar.css`,
 * `CommandPalette.css` (recorded in the manual-QA checklist for 8.2).
 *
 * Constraints honored:
 *  - It NEVER mutates layout or CSS — it only reads `scrollWidth`/`clientWidth`
 *    off an existing element and logs. The already-responsive shell grid in
 *    `App.css` is untouched (Requirement 3.13).
 *  - The entire body is gated behind `import.meta.env.DEV`, so production builds
 *    tree-shake it to a no-op (no observers, no listeners, zero side effects).
 *
 * Live at-window-width enumeration needs a running renderer and is deferred to
 * the Task 11 runtime/QA checklist; only the detector LOGIC is headless-tested.
 */
export function useClipWatch(viewId: string): void {
  useEffect(() => {
    // Inert in production: `import.meta.env.DEV` is statically `false` in prod
    // builds, so this early return makes the rest dead code (tree-shaken away).
    if (!import.meta.env.DEV) return
    if (typeof document === 'undefined' || typeof ResizeObserver === 'undefined') return

    const el = document.getElementById('main')
    if (!el) return

    const check = (): void => {
      const { clipped, overflow } = detectClip({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })
      if (clipped) {
        console.warn(formatClipOffender({ viewId, overflow, viewportWidth: window.innerWidth }))
      }
    }

    // Measure once after the current view's layout settles, then on every
    // size change of the view container and the window.
    const raf = requestAnimationFrame(check)
    const ro = new ResizeObserver(check)
    ro.observe(el)
    window.addEventListener('resize', check)

    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('resize', check)
    }
  }, [viewId])
}
