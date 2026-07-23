import { useEffect, useState } from 'react'
import type { AgentControl, AgentEvent } from '@shared/types'
import { pointerTargetFromEvent, type PointerTarget } from './pointerTarget'

/** Minimal window.codexa surface the overlay needs (preload is shared across
 *  windows, so these are available here without the main renderer's api lib). */
interface OverlayBridge {
  onAgentControl(cb: (c: AgentControl) => void): () => void
  onAgentEvent(cb: (e: AgentEvent) => void): () => void
}
const bridge = (globalThis as unknown as { codexa?: OverlayBridge }).codexa

/**
 * The desktop-control visual overlay: a sparkling light-blue border while the
 * agent is driving the desktop, a mode badge, and — in FOREGROUND mode, where
 * the real pointer actually moves — an agent cursor that glides to each target
 * with a click ripple. In background mode cua paints its own cursor, so we show
 * the border + badge only (no second cursor).
 */
export function OverlayView() {
  const [active, setActive] = useState(false)
  const [mode, setMode] = useState<'background' | 'foreground' | undefined>(undefined)
  const [target, setTarget] = useState<PointerTarget | null>(null)
  const [rippleKey, setRippleKey] = useState(0)

  useEffect(() => {
    if (!bridge) return
    const offControl = bridge.onAgentControl((c) => {
      if (c.surface !== 'desktop') return
      setActive(c.active)
      setMode(c.mode)
      // Seed the cursor at screen CENTER when control begins so the FIRST real
      // action animates as a smooth glide from the middle of the screen to its
      // target (instead of popping into existence already there). Cleared on exit.
      setTarget(c.active ? { x: 0.5, y: 0.5, kind: 'move' } : null)
    })
    const offEvent = bridge.onAgentEvent((e) => {
      const t = pointerTargetFromEvent(e)
      if (!t) return
      setTarget(t)
      // Pulse a ripple on the actions that "land" somewhere — a click or the end
      // of a slide/drag, and a scroll (its own directional pulse). A bare move
      // just glides with no ripple.
      if (t.kind === 'click' || t.kind === 'drag' || t.kind === 'scroll') setRippleKey((k) => k + 1)
    })
    return () => {
      offControl()
      offEvent()
    }
  }, [])

  if (!active) return null

  // Show the glide cursor whenever the EFFECTIVE engine is foreground (xdotool
  // moves the real pointer). In background mode cua paints its own cursor, so we
  // don't draw a second one. `mode` is the effective engine (see effectiveMode()).
  const showCursor = mode === 'foreground' && target !== null
  const left = target ? `${(target.x * 100).toFixed(3)}%` : '50%'
  const top = target ? `${(target.y * 100).toFixed(3)}%` : '50%'

  return (
    <div className="cdx-overlay" aria-hidden="true">
      <div className={`cdx-overlay__border cdx-overlay__border--${mode ?? 'background'}`} />
      <div className="cdx-overlay__badge">
        <span className="cdx-overlay__dot" />
        Agent controlling{mode ? ` · ${mode}` : ''}
      </div>
      {showCursor && (
        <div className="cdx-overlay__cursor" style={{ left, top }}>
          <span className="cdx-overlay__cursor-core" />
          <span key={rippleKey} className={`cdx-overlay__ripple cdx-overlay__ripple--${target?.kind ?? 'move'}`} />
        </div>
      )}
    </div>
  )
}
