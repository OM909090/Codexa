import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { imageViewer } from '../lib/imageViewer'
import './ImageViewer.css'

/**
 * App-level full-screen image lightbox. Subscribes to the imageViewer store so
 * any image (composer attachment, tool output, clip) can be clicked to view it
 * large. Click the backdrop or press Esc to close.
 */
export function ImageViewer() {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => imageViewer.on(setSrc), [])

  useEffect(() => {
    if (!src) return
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setSrc(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [src])

  if (!src) return null

  return (
    <div className="cdx-imgview" role="dialog" aria-modal="true" aria-label="Image preview" onClick={() => setSrc(null)}>
      <button className="cdx-imgview__close" onClick={() => setSrc(null)} aria-label="Close preview">
        <X size={18} />
      </button>
      <img className="cdx-imgview__img" src={src} alt="Preview" onClick={(e) => e.stopPropagation()} />
    </div>
  )
}
