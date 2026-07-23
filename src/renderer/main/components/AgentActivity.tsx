import { AnimatePresence, motion } from 'framer-motion'
import type { AgentActivityState } from '../lib/agentActivity'
import './AgentActivity.css'

export type { AgentActivityState }

export interface AgentActivityProps {
  /** Present-tense phase, e.g. "Searching the web". */
  label: string
  /** Tighter spacing/size for the narrow code-agent composer. */
  compact?: boolean
}

/**
 * A compact, shimmering status line shown just above the input while the agent
 * works — the live replacement for the old static "agent is working" text. The
 * label reflects the agent's ACTUAL current phase (thinking, searching the web,
 * reading files, running commands, …) and cross-fades as the phase changes.
 * The shimmer + pulsing orb are pure CSS (frozen under reduced motion).
 */
export function AgentActivity({ label, compact = false }: AgentActivityProps) {
  return (
    <div className={`cdx-activity ${compact ? 'cdx-activity--compact' : ''}`} role="status" aria-live="polite">
      <span className="cdx-activity__orb" aria-hidden="true" />
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={label}
          className="cdx-activity__text"
          initial={{ opacity: 0, y: 5 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -5 }}
          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
        >
          {label}
          <span className="cdx-activity__dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        </motion.span>
      </AnimatePresence>
    </div>
  )
}

AgentActivity.displayName = 'AgentActivity'
