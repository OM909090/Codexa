import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { ArrowLeft, ArrowRight, RotateCw, Loader2, X, Crop } from 'lucide-react'
import type { BrowserState, WorkspaceId } from '@shared/types'
import type { ClipInspect } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from '../components/Toast'
import { clipBus } from '../lib/clipBus'
import { swallow } from '@shared/swallow'
import './BrowserView.css'

interface SelRect { x: number; y: number; w: number; h: number }

/**
 * Host surface for the agent-controlled embedded browser. The actual page is a
 * main-process `WebContentsView` layered over the `.cdx-browser__viewport`
 * region — this component measures that region and reports its bounds to the
 * backend so the native view tracks the layout.
 *
 * Visual clip: because the native view sits ABOVE the renderer, the drag-select
 * can't run over the live view. Instead we capture a screenshot, hide the
 * native view, and let the user drag over the screenshot in the renderer (full
 * control, always visible). The selection is cropped in-canvas and referenced
 * into the workspace composer alongside DevTools-grade DOM data.
 */
export function BrowserView({ workspace = 'assistant' }: { workspace?: WorkspaceId }) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const [state, setState] = useState<BrowserState>({
    url: '',
    title: '',
    canGoBack: false,
    canGoForward: false,
    loading: false
  })
  const [input, setInput] = useState('')
  const [closed, setClosed] = useState(false)
  // Clip mode: the frozen screenshot the user drags over (native view hidden).
  const [clipShot, setClipShot] = useState<string | null>(null)
  const [busyClip, setBusyClip] = useState(false)
  const [sel, setSel] = useState<SelRect | null>(null)
  const dragStart = useRef<{ x: number; y: number } | null>(null)
  const clipping = clipShot !== null
  // Live agent-control indicator: true while the agent is actively driving the
  // native view, cleared after a short idle. Because the native WebContentsView
  // is layered ABOVE this renderer region, per-action cues can't be drawn over
  // the live page (the clip feature hides the view for exactly this reason), so
  // the visible signal is an OUTSET glowing border painted outside the view's
  // bounds. Driven by the browser:action signal; gated by prefers-reduced-motion.
  const [controlling, setControlling] = useState(false)
  const controlTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Always-fresh reference to cancelClip so the Esc key listener (registered
  // once per clip session) never invokes a stale closure that captured an old
  // `closed`/state snapshot.
  const cancelClipRef = useRef<() => void>(() => undefined)

  // Keep the native view aligned with the viewport region (paused during clip).
  useLayoutEffect(() => {
    if (!hasBridge) return
    const el = viewportRef.current
    if (!el) return

    const sync = (): void => {
      if (closed || clipping) return
      const r = el.getBoundingClientRect()
      void codexa.browserSetBounds({ x: r.x, y: r.y, width: r.width, height: r.height }, workspace)
    }
    sync()
    void codexa.browserShow(!closed && !clipping, workspace)

    const ro = new ResizeObserver(sync)
    ro.observe(el)
    window.addEventListener('resize', sync)
    const raf = requestAnimationFrame(sync)

    return () => {
      ro.disconnect()
      window.removeEventListener('resize', sync)
      cancelAnimationFrame(raf)
      void codexa.browserShow(false, workspace)
    }
  }, [closed, clipping, workspace])

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa.getBrowserState(workspace).then((s) => {
      if (!alive) return
      setState(s)
      setInput((prev) => (document.activeElement?.id === 'cdx-url' ? prev : s.url))
    }).catch((err) => swallow(err, 'ui.browser_state_failed', { workspace }))
    const unsub = codexa.onBrowserState((s) => {
      setState(s)
      setInput((prev) => (document.activeElement?.id === 'cdx-url' ? prev : s.url))
    })
    return () => { alive = false; unsub() }
  }, [workspace])

  // Browser click-map staleness (§2.33): a navigation / in-page DOM change
  // invalidated the last snapshot()/inspect ref map. Warn the user (the agent
  // must take a fresh browser_snapshot before acting on a stale data-codexa-ref).
  // Consumes the spine signal `browser:clickmap-stale` — no parallel mechanism.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onBrowserClickmapStale(() => {
      pushToast('The page changed — the agent needs a fresh snapshot before clicking by reference.', 'warning', 5000)
    })
  }, [])

  // Live agent-control visuals (browser:action): while the agent drives the
  // native view, glow the viewport border. Each action refreshes an idle timer
  // so the glow reflects ACTIVE control rather than a single stale action.
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onBrowserAction(() => {
      setControlling(true)
      if (controlTimer.current) clearTimeout(controlTimer.current)
      controlTimer.current = setTimeout(() => setControlling(false), 1200)
    })
    return () => {
      unsub()
      if (controlTimer.current) clearTimeout(controlTimer.current)
    }
  }, [])

  // Esc cancels an in-progress clip. Calls through the ref so it always runs the
  // latest cancelClip (no stale closure), while the listener stays registered
  // for the whole clip session.
  useEffect(() => {
    if (!clipping) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') cancelClipRef.current() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [clipping])

  const go = (): void => {
    const url = input.trim()
    if (!url) return
    if (closed) setClosed(false)
    void codexa.browserNavigate(url, workspace)
  }

  const closeBrowser = (): void => {
    setClosed(true)
    void codexa.browserShow(false, workspace)
  }

  const startClip = (): void => {
    if (clipping || busyClip || closed || !state.url) return
    setBusyClip(true)
    void codexa
      .browserScreenshot(workspace)
      .then((dataUrl) => {
        if (!dataUrl) {
          pushToast('Could not capture the page — it may still be loading.', 'error')
          return
        }
        void codexa.browserShow(false, workspace) // hide native view so the overlay is on top
        setSel(null)
        setClipShot(dataUrl)
        pushToast('Drag to select a region · Esc to cancel', 'info', 3200)
      })
      .catch(() => pushToast('Clip failed', 'error'))
      .finally(() => setBusyClip(false))
  }

  const cancelClip = (): void => {
    setClipShot(null)
    setSel(null)
    dragStart.current = null
    if (!closed) void codexa.browserShow(true, workspace)
  }
  // Keep the Esc-listener's ref pointing at the current cancelClip (fresh
  // `closed` + setters) every render.
  cancelClipRef.current = cancelClip

  const onOverlayDown = (e: ReactMouseEvent): void => {
    const rect = e.currentTarget.getBoundingClientRect()
    dragStart.current = { x: e.clientX - rect.left, y: e.clientY - rect.top }
    setSel({ x: dragStart.current.x, y: dragStart.current.y, w: 0, h: 0 })
  }

  const onOverlayMove = (e: ReactMouseEvent): void => {
    if (!dragStart.current) return
    const rect = e.currentTarget.getBoundingClientRect()
    const cx = e.clientX - rect.left
    const cy = e.clientY - rect.top
    const s = dragStart.current
    setSel({ x: Math.min(s.x, cx), y: Math.min(s.y, cy), w: Math.abs(cx - s.x), h: Math.abs(cy - s.y) })
  }

  const onOverlayUp = (): void => {
    const region = sel
    dragStart.current = null
    if (!region || region.w < 6 || region.h < 6) {
      setSel(null)
      return
    }
    void finishClip(region)
  }

  /** Crop the selection from the screenshot, gather DOM data, hand to composer. */
  const finishClip = async (region: SelRect): Promise<void> => {
    const img = imgRef.current
    if (!img) { cancelClip(); return }
    const scaleX = img.naturalWidth / img.clientWidth
    const scaleY = img.naturalHeight / img.clientHeight

    // Crop to a PNG data-URL.
    let cropped = ''
    try {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(region.w * scaleX))
      canvas.height = Math.max(1, Math.round(region.h * scaleY))
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.drawImage(
          img,
          region.x * scaleX, region.y * scaleY, region.w * scaleX, region.h * scaleY,
          0, 0, canvas.width, canvas.height
        )
        cropped = canvas.toDataURL('image/png')
      }
    } catch {
      cropped = ''
    }

    // Inspect the element at the selection's center (normalized [0,1]).
    const nx = (region.x + region.w / 2) / img.clientWidth
    const ny = (region.y + region.h / 2) / img.clientHeight
    let dom: ClipInspect | null = null
    try {
      dom = await codexa.browserInspectAt(nx, ny, workspace)
    } catch {
      dom = null
    }

    // Restore the native view and exit clip mode.
    cancelClip()

    if (!cropped) {
      pushToast('Could not crop the selection.', 'error')
      return
    }

    const contextText = dom
      ? `Regarding this clipped region of ${dom.url} (element \`${dom.selector}\`${dom.matchCount > 1 ? `, ${dom.matchCount} matches` : ''}): `
      : `Regarding this clipped region of ${state.url}: `
    const payload = {
      event: 'visual_clip',
      timestamp: new Date().toISOString(),
      capture: { image: '(attached image on this message)', format: 'png' },
      dom: dom
        ? {
            selector: dom.selector,
            xpath: dom.xpath,
            tag: dom.tag,
            class_list: dom.classList,
            id: dom.id,
            text_content_preview: dom.textPreview,
            computed_styles: dom.computedStyles,
            matches_on_page: dom.matchCount
          }
        : null,
      source: { file_path: null, component_name: null, line_start: null, line_end: null, framework: null, page_url: dom?.url ?? state.url },
      html_fragment: dom?.html ?? null
    }

    clipBus.emit({
      workspace,
      imageDataUrl: cropped,
      contextText,
      payloadJson: JSON.stringify(payload, null, 2)
    })
    pushToast('Clip added to the composer — describe what to change, then send.', 'success', 3200)
  }

  return (
    <div className="cdx-browser">
      <div className="cdx-browser__chrome">
        <div className="cdx-browser__nav">
          <button className="cdx-browser__btn" disabled={!state.canGoBack} onClick={() => void codexa.browserBack(workspace)} aria-label="Back">
            <ArrowLeft size={15} />
          </button>
          <button className="cdx-browser__btn" disabled={!state.canGoForward} onClick={() => void codexa.browserForward(workspace)} aria-label="Forward">
            <ArrowRight size={15} />
          </button>
          <button className="cdx-browser__btn" onClick={() => void codexa.browserReload(workspace)} aria-label="Reload">
            {state.loading ? <Loader2 size={15} className="cdx-spin" /> : <RotateCw size={15} />}
          </button>
        </div>
        <input
          id="cdx-url"
          className="cdx-browser__url"
          aria-label="Address bar"
          value={input}
          placeholder="Search or enter address — the agent drives this too"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && go()}
          spellCheck={false}
        />
        <span className="cdx-browser__title" title={state.title}>{state.title}</span>
        <button
          className={`cdx-browser__btn cdx-browser__btn--clip ${clipping ? 'active' : ''}`}
          onClick={clipping ? cancelClip : startClip}
          disabled={busyClip || closed || !state.url}
          aria-label={clipping ? 'Cancel clip' : 'Clip a region for the agent'}
          aria-pressed={clipping}
          title={clipping ? 'Cancel clip (Esc)' : 'Clip a region — select part of the page to reference in the composer'}
        >
          {busyClip ? <Loader2 size={15} className="cdx-spin" /> : <Crop size={15} />}
        </button>
        <button className="cdx-browser__btn cdx-browser__btn--close" onClick={closeBrowser} aria-label="Close browser" title="Close browser">
          <X size={15} />
        </button>
      </div>
      <div
        ref={viewportRef}
        className={`cdx-browser__viewport ${controlling && !clipping ? 'cdx-browser__viewport--controlling' : ''}`}
      >
        {(closed || !state.url) && !clipping && (
          <div className="cdx-browser__placeholder">
            <p>{closed ? 'Browser closed' : 'Embedded browser'}</p>
            <span>
              {closed
                ? 'Enter a URL above to reopen it, or ask the assistant to browse.'
                : 'Enter a URL above, or ask the assistant to browse for you.'}
            </span>
          </div>
        )}
        {clipping && clipShot && (
          <div
            className="cdx-clip"
            onMouseDown={onOverlayDown}
            onMouseMove={onOverlayMove}
            onMouseUp={onOverlayUp}
            role="application"
            aria-label="Drag to select a region"
          >
            <img ref={imgRef} src={clipShot} alt="" className="cdx-clip__shot" draggable={false} />
            <div className="cdx-clip__hint">Drag to clip a region · Esc to cancel</div>
            {sel && sel.w > 0 && (
              <div
                className="cdx-clip__box"
                style={{ left: sel.x, top: sel.y, width: sel.w, height: sel.h }}
              />
            )}
          </div>
        )}
      </div>
    </div>
  )
}
