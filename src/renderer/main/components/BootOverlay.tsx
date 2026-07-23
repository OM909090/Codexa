import { AnimatePresence, motion } from 'framer-motion'
import { Loader } from './Loader'
import './BootOverlay.css'

export interface BootOverlayProps {
  /** While true the overlay covers the whole app; it fades out when cleared. */
  show: boolean
  title?: string
  subtitle?: string
}

/**
 * Full-window boot curtain shown on launch until the backend is responsive and
 * the previous sessions have been rehydrated from disk. Sits above every
 * workspace (fixed, high z-index) so the loader is the same in each view, and
 * fades out once boot completes. Backdrop matches the app shell so there's no
 * flash of an empty, half-mounted UI while sessions restore.
 */
export function BootOverlay({ show, title, subtitle }: BootOverlayProps) {
  return (
    <AnimatePresence>
      {show && (
        <motion.div
          className="cdx-boot"
          initial={{ opacity: 1 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
          aria-label="Loading Codexa"
        >
          <Loader size="lg" {...(title ? { title } : {})} {...(subtitle ? { subtitle } : {})} />
        </motion.div>
      )}
    </AnimatePresence>
  )
}

BootOverlay.displayName = 'BootOverlay'
