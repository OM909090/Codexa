import type { Editor } from 'tldraw'

/**
 * Renderer-side registry of live tldraw editors, keyed by WORKSPACE (one board
 * per workspace). The mounted {@link WhiteboardCanvas} registers its editor here
 * so an export action can rasterize the CURRENT board without prop-drilling the
 * editor up through the pane. Approach A of the export feature: rasterize via
 * the mounted editor (`editor.toImage`) rather than a headless renderer.
 */
const editors = new Map<string, Editor>()

/** Register (or, with null, unregister) the live editor for a workspace key. */
export function registerWhiteboardEditor(key: string, editor: Editor | null): void {
  if (editor) editors.set(key, editor)
  else editors.delete(key)
}

/**
 * Rasterize the current board for `key` to a PNG data URL via the mounted
 * editor. Returns null when no editor is mounted for that key or the board is
 * empty (nothing to export). The heavy tldraw runtime does the raster, so this
 * only works while the whiteboard pane is mounted (operator viewing it, or the
 * agent having revealed it) — a fully-headless export would need an offscreen
 * renderer.
 */
export async function exportWhiteboardPng(key: string): Promise<string | null> {
  const editor = editors.get(key)
  if (!editor) return null
  const ids = [...editor.getCurrentPageShapeIds()]
  if (ids.length === 0) return null
  const result = await editor.toImage(ids, { format: 'png', background: true })
  return await blobToDataUrl(result.blob)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('failed to read image blob'))
    reader.readAsDataURL(blob)
  })
}
