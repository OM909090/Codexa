import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { swallow } from '@shared/swallow'
import { createPortal } from 'react-dom'
import { Pencil, Eraser, Undo2, Trash2, X, Check } from 'lucide-react'
import { MARKER_COLORS, STROKE_DEFAULT, STROKE_MIN, STROKE_MAX, clampStroke, mapToCanvas } from '../lib/imageMarker'
import './ImageMarkerModal.css'

/**
 * Fullscreen image annotator for a composer attachment. The user marks up the
 * image (freehand, multiple colors, eraser, undo, clear) and Saves — the parent
 * receives the composited PNG data URL and swaps ONLY the in-composer copy, so
 * the model sees the annotated image while the device source file is untouched.
 *
 * Two stacked canvases at the image's INTRINSIC resolution (CSS-scaled to fit):
 * a base canvas holding the image and an overlay canvas holding strokes. The
 * eraser uses destination-out on the overlay only, so it removes marks without
 * touching the underlying image. Save composites base + overlay.
 */
export function ImageMarkerModal({
  src,
  name,
  onSave,
  onClose
}: {
  src: string
  name: string
  onSave: (dataUrl: string) => void
  onClose: () => void
}) {
  const baseRef = useRef<HTMLCanvasElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const drawing = useRef(false)
  const last = useRef<{ x: number; y: number } | null>(null)
  const undoStack = useRef<ImageData[]>([])
  const [color, setColor] = useState<string>(MARKER_COLORS[0] ?? '#ff3b30')
  const [stroke, setStroke] = useState<number>(STROKE_DEFAULT)
  const [eraser, setEraser] = useState(false)
  const [ready, setReady] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [dims, setDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  // The DISPLAY size of the image (the canvases keep their intrinsic size and
  // are scaled by CSS). It is computed here so the overlay and the base canvas
  // are guaranteed to occupy the SAME box — with CSS alone the canvas was
  // scaled by `max-height` while the overlay filled its wrapper, so the marks
  // landed somewhere else entirely.
  const [display, setDisplay] = useState<{ w: number; h: number } | null>(null)

  // Load the image, size both canvases to its natural resolution, draw the base.
  useEffect(() => {
    let alive = true
    setLoadError(null)
    const img = new Image()
    img.onload = () => {
      if (!alive) return
      const w = img.naturalWidth || img.width
      const h = img.naturalHeight || img.height
      setDims({ w, h })
      const base = baseRef.current
      const overlay = overlayRef.current
      if (base && overlay) {
        base.width = w
        base.height = h
        overlay.width = w
        overlay.height = h
        base.getContext('2d')?.drawImage(img, 0, 0, w, h)
      }
      setReady(true)
    }
    img.onerror = () => {
      if (!alive) return
      setLoadError('That image could not be loaded, so there is nothing to mark up.')
      setReady(true)
    }
    img.src = src
    return () => {
      alive = false
    }
  }, [src])

  // Fit the image into the stage: the same box for the base and the overlay.
  useEffect(() => {
    if (!ready || !dims.w || !dims.h) return
    const fit = (): void => {
      const stage = stageRef.current
      if (!stage) return
      const pad = 40
      const maxW = Math.max(80, stage.clientWidth - pad)
      const maxH = Math.max(80, stage.clientHeight - pad)
      const scale = Math.min(maxW / dims.w, maxH / dims.h, 1)
      setDisplay({ w: Math.round(dims.w * scale), h: Math.round(dims.h * scale) })
    }
    fit()
    const ro = new ResizeObserver(fit)
    if (stageRef.current) ro.observe(stageRef.current)
    return () => ro.disconnect()
  }, [dims.h, dims.w, ready])

  const overlayCtx = (): CanvasRenderingContext2D | null => overlayRef.current?.getContext('2d') ?? null

  const beginStroke = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    const overlay = overlayRef.current
    const ctx = overlayCtx()
    if (!overlay || !ctx || !ready) return
    // Snapshot for undo BEFORE the stroke.
    try {
      undoStack.current.push(ctx.getImageData(0, 0, overlay.width, overlay.height))
      if (undoStack.current.length > 40) undoStack.current.shift()
    } catch (err) {
      // getImageData throws on a tainted canvas; annotations still work but UNDO
      // silently stops recording, so the user's next undo does nothing.
      swallow(err, 'ui.canvas_snapshot_failed')
    }
    drawing.current = true
    const p = mapToCanvas(overlay.getBoundingClientRect(), overlay.width, overlay.height, e.clientX, e.clientY)
    last.current = p
    // A single tap should leave a dot.
    paintSegment(ctx, p, p)
    overlay.setPointerCapture?.(e.pointerId)
  }

  const moveStroke = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
    const overlay = overlayRef.current
    const ctx = overlayCtx()
    if (!drawing.current || !overlay || !ctx || !last.current) return
    const p = mapToCanvas(overlay.getBoundingClientRect(), overlay.width, overlay.height, e.clientX, e.clientY)
    paintSegment(ctx, last.current, p)
    last.current = p
  }

  const endStroke = (): void => {
    drawing.current = false
    last.current = null
  }

  const paintSegment = (ctx: CanvasRenderingContext2D, a: { x: number; y: number }, b: { x: number; y: number }): void => {
    ctx.save()
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    if (eraser) {
      ctx.globalCompositeOperation = 'destination-out'
      ctx.lineWidth = stroke * 2.2
      ctx.strokeStyle = 'rgba(0,0,0,1)'
    } else {
      ctx.globalCompositeOperation = 'source-over'
      ctx.lineWidth = stroke
      ctx.strokeStyle = color
    }
    ctx.beginPath()
    ctx.moveTo(a.x, a.y)
    ctx.lineTo(b.x, b.y)
    ctx.stroke()
    ctx.restore()
  }

  const undo = useCallback((): void => {
    const ctx = overlayCtx()
    const prev = undoStack.current.pop()
    if (ctx && prev) ctx.putImageData(prev, 0, 0)
  }, [])

  const clearAll = useCallback((): void => {
    const overlay = overlayRef.current
    const ctx = overlayCtx()
    if (overlay && ctx) {
      undoStack.current.push(ctx.getImageData(0, 0, overlay.width, overlay.height))
      ctx.clearRect(0, 0, overlay.width, overlay.height)
    }
  }, [])

  const save = (): void => {
    const base = baseRef.current
    const overlay = overlayRef.current
    if (!base || !overlay) return onClose()
    const out = document.createElement('canvas')
    out.width = base.width
    out.height = base.height
    const ctx = out.getContext('2d')
    if (!ctx) return onClose()
    ctx.drawImage(base, 0, 0)
    ctx.drawImage(overlay, 0, 0)
    try {
      onSave(out.toDataURL('image/png'))
    } catch (err) {
      // A canvas tainted by a cross-origin image cannot be exported. Say so —
      // the marks looked fine, so a silent failure here is mystifying.
      swallow(err, 'ui.image_marker_export_failed', { name })
      setLoadError('These annotations could not be saved — the image came from another app.')
    }
  }

  // Esc closes; Ctrl/Cmd+Z undoes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        undo()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, undo])

  return createPortal(
    <div className="cdx-marker" role="dialog" aria-modal="true" aria-label={`Annotate ${name}`}>
      <div className="cdx-marker__bar">
        <span className="cdx-marker__title" title={name}>{name}</span>
        <div className="cdx-marker__colors">
          {MARKER_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              className={`cdx-marker__swatch ${!eraser && color === c ? 'active' : ''}`}
              style={{ background: c }}
              onClick={() => { setColor(c); setEraser(false) }}
              aria-label={`Color ${c}`}
              aria-pressed={!eraser && color === c}
            />
          ))}
        </div>
        <label className="cdx-marker__size" title="Brush size">
          <input
            type="range"
            min={STROKE_MIN}
            max={STROKE_MAX}
            value={stroke}
            onChange={(e) => setStroke(clampStroke(Number(e.target.value)))}
          />
          <span className="cdx-marker__size-value">{stroke}px</span>
        </label>
        <button
          type="button"
          className={`cdx-marker__btn ${!eraser ? 'active' : ''}`}
          onClick={() => setEraser(false)}
          aria-label="Marker"
          title="Marker"
        >
          <Pencil size={15} />
        </button>
        <button
          type="button"
          className={`cdx-marker__btn ${eraser ? 'active' : ''}`}
          onClick={() => setEraser(true)}
          aria-label="Eraser"
          title="Eraser"
        >
          <Eraser size={15} />
        </button>
        <button type="button" className="cdx-marker__btn" onClick={undo} aria-label="Undo" title="Undo (Ctrl+Z)">
          <Undo2 size={15} />
        </button>
        <button type="button" className="cdx-marker__btn" onClick={clearAll} aria-label="Clear all" title="Clear all marks">
          <Trash2 size={15} />
        </button>
        <div className="cdx-marker__spacer" />
        <button type="button" className="cdx-marker__btn cdx-marker__cancel" onClick={onClose} aria-label="Cancel" title="Cancel">
          <X size={16} />
        </button>
        <button type="button" className="cdx-marker__btn cdx-marker__save" onClick={save} aria-label="Save annotations" title="Save">
          <Check size={16} /> Save
        </button>
      </div>
      <div className="cdx-marker__stage" ref={stageRef}>
        {loadError ? (
          <p className="cdx-marker__error">{loadError}</p>
        ) : (
          <div
            className="cdx-marker__canvaswrap"
            style={display ? { width: `${display.w}px`, height: `${display.h}px` } : undefined}
          >
            <canvas ref={baseRef} className="cdx-marker__base" />
            <canvas
              ref={overlayRef}
              className={`cdx-marker__overlay ${eraser ? 'is-eraser' : 'is-marker'}`}
              onPointerDown={beginStroke}
              onPointerMove={moveStroke}
              onPointerUp={endStroke}
              onPointerLeave={endStroke}
              onPointerCancel={endStroke}
            />
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}
