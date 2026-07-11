import * as Dialog from '@radix-ui/react-dialog'
import { AnimatePresence, motion } from 'framer-motion'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { SPRING_SNAPPY, TRANSITION_FAST } from '../lib/motion'
import './Modal.css'

interface ModalProps {
  open: boolean
  onClose: () => void
  title?: ReactNode
  description?: ReactNode
  children: ReactNode
  footer?: ReactNode
  size?: 'sm' | 'md' | 'lg'
}

export function Modal({ open, onClose, title, description, children, footer, size = 'md' }: ModalProps) {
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
            <Dialog.Content asChild aria-describedby={undefined}>
              <motion.div
                className={`cdx-modal cdx-modal--${size}`}
                initial={{ opacity: 0, scale: 0.96, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: 12 }}
                transition={SPRING_SNAPPY}
              >
                {(title || description) && (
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
                )}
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
