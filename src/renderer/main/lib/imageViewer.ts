type Listener = (src: string | null) => void

/**
 * Tiny global store for a full-screen image lightbox. Any image in the app can
 * call `openImage(src)` to view it large; the single <ImageViewer/> mounted at
 * the app root renders it.
 */
class ImageViewer {
  private listeners = new Set<Listener>()

  open(src: string): void {
    for (const l of this.listeners) l(src)
  }

  close(): void {
    for (const l of this.listeners) l(null)
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
}

export const imageViewer = new ImageViewer()

/** Open a full-screen preview of the given image source (data-URL or http). */
export function openImage(src: string): void {
  if (src) imageViewer.open(src)
}
