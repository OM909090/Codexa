import type { Transition, Variants } from 'framer-motion'

/**
 * Codified motion presets from the design system (09-theme-tokens §9.3).
 * Components import these instead of hand-tuning springs.
 */
export const SPRING_SNAPPY: Transition = { type: 'spring', stiffness: 400, damping: 30 }
export const SPRING_SMOOTH: Transition = { type: 'spring', stiffness: 260, damping: 28 }
export const SPRING_GENTLE: Transition = { type: 'spring', stiffness: 180, damping: 24 }
export const SPRING_BOUNCY: Transition = { type: 'spring', stiffness: 500, damping: 20 }

export const TRANSITION_FAST: Transition = { duration: 0.1, ease: [0.22, 1, 0.36, 1] }
export const TRANSITION_NORMAL: Transition = { duration: 0.15, ease: [0.22, 1, 0.36, 1] }
export const TRANSITION_SLOW: Transition = { duration: 0.25, ease: [0.22, 1, 0.36, 1] }

export const fadeUp: Variants = {
  hidden: { opacity: 0, y: 8 },
  visible: { opacity: 1, y: 0, transition: TRANSITION_NORMAL }
}

export const fadeIn: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: TRANSITION_NORMAL }
}

export const scaleIn: Variants = {
  hidden: { opacity: 0, scale: 0.96 },
  visible: { opacity: 1, scale: 1, transition: SPRING_SNAPPY },
  exit: { opacity: 0, scale: 0.96, transition: TRANSITION_FAST }
}

export const listStagger: Variants = {
  visible: { transition: { staggerChildren: 0.04 } }
}

export const listItem: Variants = {
  hidden: { opacity: 0, y: 6 },
  visible: { opacity: 1, y: 0, transition: SPRING_SNAPPY }
}

export const popIn: Variants = {
  hidden: { opacity: 0, scale: 0.95, y: -8 },
  visible: { opacity: 1, scale: 1, y: 0, transition: SPRING_SNAPPY },
  exit: { opacity: 0, scale: 0.95, y: -8, transition: TRANSITION_FAST }
}
