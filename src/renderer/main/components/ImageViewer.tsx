import { useEffect, useState, type CSSProperties } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { imageViewer } from '../lib/imageViewer'
import './ImageViewer.css'

/** Screen-reader-only styling for the dialog title. */
const VISUALLY_HIDDEN: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
  border: 0
}

/**
 * App-level full-screen image lightbox. Subscribes to the imageViewer store so
 * any image (composer attachment, tool output, clip) can be clicked to view it
 * large. Click the backdrop or press Esc to close.
 *
 * Uses Radix Dialog directly (rather than the shared Modal wrapper, whose
 * 680px max width would shrink the image) so the lightbox gets a real focus
 * trap, Escape handling, and focus return to the element that opened it.
 */
export function ImageViewer() {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => imageViewer.on(setSrc), [])

  return (
    <Dialog.Root open={src !== null} onOpenChange={(open) => { if (!open) setSrc(null) }}>
      <Dialog.Portal>
        <Dialog.Overlay className="cdx-imgview__overlay" />
        <Dialog.Content
          className="cdx-imgview"
          aria-label="Image preview"
          onClick={() => setSrc(null)}
        >
          <Dialog.Title style={VISUALLY_HIDDEN}>Image preview</Dialog.Title>
          <Dialog.Close asChild>
            <button className="cdx-imgview__close" aria-label="Close preview">
              <X size={18} />
            </button>
          </Dialog.Close>
          {src && (
            <img
              className="cdx-imgview__img"
              src={src}
              alt="Preview"
              onClick={(e) => e.stopPropagation()}
            />
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
