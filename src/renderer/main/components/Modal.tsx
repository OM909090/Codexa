import * as Dialog from '@radix-ui/react-dialog'
import { AnimatePresence, motion } from 'framer-motion'
import type { ReactNode, CSSProperties } from 'react'
import { X } from 'lucide-react'
import { SPRING_SNAPPY, TRANSITION_FAST } from '../lib/motion'
import './Modal.css'

/** Screen-reader-only styling for the fallback dialog title. */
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

interface ModalProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  size?: 'sm' | 'md' | 'lg'
  /** Accessible name used when no visible title is provided. */
  ariaLabel?: string
}

export function Modal({ open, onClose, title, description, children, footer, size = 'md', ariaLabel }: ModalProps) {
  // A meaningful name for untitled dialogs: an explicit label wins, then a
  // string title, otherwise a generic-but-honest fallback. Callers that open
  // a Modal without a title should pass ariaLabel for a specific name.
  const fallbackName = ariaLabel ?? (typeof title === 'string' ? title : 'Dialog')
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <AnimatePresence>
        {open && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild>
              <motion.div
                className="cdx-modal__backdrop"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={TRANSITION_FAST}
              />
            </Dialog.Overlay>
            {/* Do not set aria-describedby here: Radix links the dialog to
                Dialog.Description automatically when one is rendered, and
                leaves it unset when there is no description. Setting it to
                undefined unconditionally could suppress that announcement. */}
            <Dialog.Content asChild>
              <motion.div
                className={`cdx-modal cdx-modal--${size}`}
                initial={{ opacity: 0, scale: 0.96, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 12 }}
                transition={SPRING_SNAPPY}
                // The modal is centered with CSS `translate(-50%, -50%)`, but
                // framer-motion animates `scale`/`y` by writing an inline
                // `transform` that OVERRIDES that centering — which dropped the
                // modal's top-left corner at the viewport centre so it spilled
                // off the bottom-right. Compose the centering INTO every animated
                // frame so the card stays centred (and internally scrolls via
                // `max-height` + `.cdx-modal__body { overflow-y: auto }`).
                transformTemplate={(_, generated) => `translate(-50%, -50%) ${generated}`}
              >
                {/* Radix requires a Dialog.Title for the dialog to be named for
                    assistive tech (and warns if it's missing). When no visible
                    title is provided, render a visually-hidden one so the
                    dialog still has an accessible name. */}
                {!title && (
                  <Dialog.Title style={VISUALLY_HIDDEN}>{fallbackName}</Dialog.Title>
                )}
                {/* Always render the header so there is always a close button,
                    even for untitled dialogs (previously the close control
                    only existed when a title or description was given). */}
                <header className="cdx-modal__header">
                  <div className="cdx-modal__titles">
                    {title && <Dialog.Title className="cdx-modal__title">{title}</Dialog.Title>}
                    {description && (
                      <Dialog.Description className="cdx-modal__desc">{description}</Dialog.Description>
                    )}
                  </div>
                  <Dialog.Close className="cdx-modal__close" aria-label="Close">
                    <X size={16} />
                  </Dialog.Close>
                </header>
                <div className="cdx-modal__body">{children}</div>
                {footer && <footer className="cdx-modal__footer">{footer}</footer>}
              </motion.div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  )
}
