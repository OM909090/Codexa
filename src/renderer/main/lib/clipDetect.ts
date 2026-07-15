/**
 * Pure horizontal-clip detector (Requirement 2.28, Domain G — harden+repro).
 *
 * The app-shell grid in `App.css` (`grid-template-columns: auto 1fr; min-width:0`)
 * is ALREADY responsive (Requirement 3.13); when the window is sized below
 * maximized the clipping lives in per-view CSS / fixed-dimension rules. Before
 * changing any CSS (that is Task 8.2) we must ENUMERATE which views clip at which
 * widths rather than guess — so this module isolates the one measurement that
 * defines "clipped": a container whose content is wider than its box
 * (`scrollWidth > clientWidth`).
 *
 * It is deliberately PURE and DOM-free so it unit-tests headlessly in the `node`
 * vitest environment. The DOM wiring (measuring live view containers on resize)
 * lives in the dev-only `useClipWatch` hook, which is inert in production.
 */

/** The minimal box measurement needed to decide horizontal clipping. */
export interface ClipMetrics {
  /** Content width of the element (includes overflow beyond the visible box). */
  scrollWidth: number
  /** Visible inner width of the element's box. */
  clientWidth: number
}

/** The clipping verdict for a single measurement. */
export interface ClipResult {
  /** True iff content overflows horizontally (`scrollWidth > clientWidth`). */
  clipped: boolean
  /** How many px the content overflows by; never negative (`max(0, diff)`). */
  overflow: number
}

/** An enumerated offender: which view clipped, by how much, at which viewport. */
export interface ClipOffender {
  /** The active view id (see `routes.ViewId`) that was clipping. */
  viewId: string
  /** Horizontal overflow in px (from {@link detectClip}). */
  overflow: number
  /** The `window.innerWidth` at which the clip was observed. */
  viewportWidth: number
}

/**
 * Decide whether a container clips its content horizontally.
 *
 * `clipped` is true iff `scrollWidth > clientWidth`; `overflow` is
 * `max(0, scrollWidth - clientWidth)` so it is never negative even when the box
 * is wider than its content (equal or smaller → not clipped, zero overflow).
 */
export function detectClip(m: ClipMetrics): ClipResult {
  const diff = m.scrollWidth - m.clientWidth
  return { clipped: diff > 0, overflow: diff > 0 ? diff : 0 }
}

/**
 * Format a single offender as a stable, greppable log line for the enumeration
 * pass (`[clip] view=<id> overflow=<n>px viewport=<w>px`). Pure so it can be
 * unit-tested and reused by the dev overlay without pulling in the DOM.
 */
export function formatClipOffender(o: ClipOffender): string {
  return `[clip] view=${o.viewId} overflow=${o.overflow}px viewport=${o.viewportWidth}px`
}
