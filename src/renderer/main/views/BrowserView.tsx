import { useEffect, useRef, useState } from 'react'
import type { BrowserFrame } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import './BrowserView.css'

/**
 * View-only mirror of the agent's browser (BrowserOS).
 *
 * BrowserOS runs as an EXTERNAL browser with the owner's real Chrome profile;
 * while it works it streams live JPEG frames over `browser:frame`, which we
 * paint here so the owner can watch inside Codexa without a drivable surface.
 * There is no embedded browser to control anymore — the agent drives BrowserOS
 * through its own `mcp__browseros__*` tools (opened with `browser_engine_start`).
 * When frames stop (browser closed / disconnected) the mirror clears so the area
 * never freezes on a stale image.
 *
 * `workspace` is accepted for call-site compatibility (each pane passes its
 * workspace / agent scope) but the mirror reflects the single BrowserOS instance.
 */
export function BrowserView(_props: { workspace?: string } = {}) {
  const [liveFrame, setLiveFrame] = useState<BrowserFrame | null>(null)
  const frameTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Live view-only mirror (browser:frame): each frame refreshes an idle timer;
  // if frames stop, the mirror clears so the render area doesn't hold a stale
  // image after the agent closes the browser.
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onBrowserFrame((f) => {
      setLiveFrame(f)
      if (frameTimer.current) clearTimeout(frameTimer.current)
      frameTimer.current = setTimeout(() => setLiveFrame(null), 4000)
    })
    return () => {
      unsub()
      if (frameTimer.current) clearTimeout(frameTimer.current)
    }
  }, [])

  return (
    <div className="cdx-browser">
      <div className="cdx-browser__viewport">
        {liveFrame ? (
          <div className="cdx-browser__mirror" aria-label="Live browser view (read-only)">
            <img className="cdx-browser__mirror-img" src={liveFrame.dataUrl} alt="" draggable={false} />
            <div className="cdx-browser__mirror-badge">Live · view only</div>
          </div>
        ) : (
          <div className="cdx-browser__placeholder">
            <p>BrowserOS</p>
            <span>
              The agent&apos;s browser appears here — live and view-only — while it works. Ask the assistant to
              browse: it opens BrowserOS (your real Chrome profile, with your logins) and drives it for you.
            </span>
          </div>
        )}
      </div>
    </div>
  )
}
