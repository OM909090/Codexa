import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type RefObject } from 'react'
import { Crop, Loader2 } from 'lucide-react'
import type { WorkspaceId } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from './Toast'
import { clipBus } from '../lib/clipBus'
import './PaneClip.css'

interface SelRect {
  x: number
  y: number
  w: number
  h: number
}

/**
 * Region-clip tool for the render dock's DOM surfaces (file viewer + artifact
 * pane). It mirrors the browser's Crop tool, but because these surfaces are
 * rendered INSIDE the app window (iframes / <img> / markdown) — not a native
 * WebContentsView layered above — it captures the pane's pixels via the
 * app-window capture IPC (`captureWindowRegion`), freezes them as an overlay,
 * lets the user drag-select a region, crops it, and hands the crop to the
 * workspace composer (`clipBus`) as "what to change" context. Works for ANY
 * file/artifact kind (PDF, image, HTML, DOCX, markdown, mermaid, code).
 */
export function PaneClip({
  targetRef,
  workspace,
  contextLabel
}: {
  targetRef: RefObject<HTMLElement | null>
  workspace: WorkspaceId
  contextLabel: string
}) {
  const [shot, setShot] = useState<string | null>(null)
  const [rect, setRect] = useState<SelRect | null>(null)
  const [busy, setBusy] = useState(false)
  const [sel, setSel] = useState<SelRect | null>(null)
  const dragStart = useRef<{ x: number; y: number } | null>(null)
  const imgRef = useRef<HTMLImageElement>(null)

  const cancel = (): void => {
    setShot(null)
    setRect(null)
    setSel(null)
    dragStart.current = null
  }

  // Esc cancels an in-progress clip.
  useEffect(() => {
    if (!shot) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') cancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shot])

  const start = (): void => {
    const el = targetRef.current
    if (!el || busy || !hasBridge) return
    const r = el.getBoundingClientRect()
    if (r.width < 4 || r.height < 4) return
    setBusy(true)
    void codexa
      .captureWindowRegion({ x: r.x, y: r.y, width: r.width, height: r.height })
      .then((dataUrl) => {
        if (!dataUrl) {
          pushToast('Could not capture the view.', 'error')
          return
        }
        setSel(null)
        setRect({ x: r.x, y: r.y, w: r.width, h: r.height })
        setShot(dataUrl)
        pushToast('Drag to select a region · Esc to cancel', 'info', 3200)
      })
      .catch(() => pushToast('Clip failed', 'error'))
      .finally(() => setBusy(false))
  }

  const onDown = (e: ReactMouseEvent): void => {
    const r = e.currentTarget.getBoundingClientRect()
    dragStart.current = { x: e.clientX - r.left, y: e.clientY - r.top }
    setSel({ x: dragStart.current.x, y: dragStart.current.y, w: 0, h: 0 })
  }
  const onMove = (e: ReactMouseEvent): void => {
    if (!dragStart.current) return
    const r = e.currentTarget.getBoundingClientRect()
    const cx = e.clientX - r.left
    const cy = e.clientY - r.top
    const s = dragStart.current
    setSel({ x: Math.min(s.x, cx), y: Math.min(s.y, cy), w: Math.abs(cx - s.x), h: Math.abs(cy - s.y) })
  }
  const onUp = (): void => {
    const region = sel
    dragStart.current = null
    if (!region || region.w < 6 || region.h < 6) {
      setSel(null)
      return
    }
    void finish(region)
  }

  /** Crop the selection from the frozen screenshot and hand it to the composer. */
  const finish = async (region: SelRect): Promise<void> => {
    const img = imgRef.current
    if (!img) {
      cancel()
      return
    }
    const scaleX = img.naturalWidth / img.clientWidth
    const scaleY = img.naturalHeight / img.clientHeight
    let cropped = ''
    try {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(region.w * scaleX))
      canvas.height = Math.max(1, Math.round(region.h * scaleY))
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.drawImage(
          img,
          region.x * scaleX,
          region.y * scaleY,
          region.w * scaleX,
          region.h * scaleY,
          0,
          0,
          canvas.width,
          canvas.height
        )
        cropped = canvas.toDataURL('image/png')
      }
    } catch {
      cropped = ''
    }
    cancel()
    if (!cropped) {
      pushToast('Could not crop the selection.', 'error')
      return
    }
    const payload = {
      event: 'visual_clip',
      timestamp: new Date().toISOString(),
      capture: { image: '(attached image on this message)', format: 'png' },
      source: { kind: 'render_area', target: contextLabel }
    }
    clipBus.emit({
      workspace,
      imageDataUrl: cropped,
      contextText: `Regarding this clipped region of ${contextLabel}: `,
      payloadJson: JSON.stringify(payload, null, 2)
    })
    pushToast('Clip added to the composer — describe what to change, then send.', 'success', 3200)
  }

  return (
    <>
      <button
        className={`cdx-fileview__act ${shot ? 'active' : ''}`}
        onClick={shot ? cancel : start}
        disabled={busy}
        title={shot ? 'Cancel clip (Esc)' : 'Clip a region to reference in the composer'}
        aria-label={shot ? 'Cancel clip' : 'Clip a region'}
        aria-pressed={shot !== null}
      >
        {busy ? <Loader2 size={12} className="cdx-spin" /> : <Crop size={12} />}
      </button>
      {shot && rect && (
        <div
          className="cdx-paneclip"
          style={{ position: 'fixed', left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
          onMouseDown={onDown}
          onMouseMove={onMove}
          onMouseUp={onUp}
          role="application"
          aria-label="Drag to select a region"
        >
          <img ref={imgRef} src={shot} alt="" className="cdx-paneclip__shot" draggable={false} />
          <div className="cdx-paneclip__hint">Drag to clip a region · Esc to cancel</div>
          {sel && sel.w > 0 && (
            <div className="cdx-paneclip__box" style={{ left: sel.x, top: sel.y, width: sel.w, height: sel.h }} />
          )}
        </div>
      )}
    </>
  )
}
