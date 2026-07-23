/**
 * Pure helpers for the composer image marker. The canvas drawing itself lives
 * in the component (needs a real DOM canvas), but the coordinate mapping and
 * the palette are pure so they can be unit-tested and reused.
 */

/** Marker colors offered in the annotator (high-contrast, readable on photos). */
export const MARKER_COLORS: readonly string[] = [
  '#ff3b30', // red
  '#ff9500', // orange
  '#ffcc00', // yellow
  '#34c759', // green
  '#00c7be', // teal
  '#0a84ff', // blue
  '#bf5af2', // purple
  '#ffffff', // white
  '#000000' // black
]

/** Default + bounds for the marker/eraser stroke width (in image pixels). */
export const STROKE_MIN = 2
export const STROKE_MAX = 60
export const STROKE_DEFAULT = 8

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Map a pointer's viewport coordinate to a coordinate in the canvas's INTRINSIC
 * pixel space. The canvas is drawn at the image's natural resolution but shown
 * CSS-scaled (letterboxed) to fit the modal, so pointer coords must be scaled
 * by the displayed→intrinsic ratio for strokes to land where the user aims and
 * to be saved at full resolution. Degrades safely on a zero-sized box.
 */
export function mapToCanvas(rect: Box, natW: number, natH: number, clientX: number, clientY: number): { x: number; y: number } {
  const w = rect.width || 1
  const h = rect.height || 1
  const x = ((clientX - rect.left) / w) * natW
  const y = ((clientY - rect.top) / h) * natH
  return {
    x: clamp(x, 0, natW),
    y: clamp(y, 0, natH)
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : lo))
}

/** Clamp a requested stroke width into the allowed range. */
export function clampStroke(v: number): number {
  return clamp(Math.round(v), STROKE_MIN, STROKE_MAX)
}
