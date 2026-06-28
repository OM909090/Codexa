/**
 * Shared framer-motion variants + transitions for the Codexa UI.
 * Import these everywhere so entrance/hover/list animations stay consistent
 * across the Dashboard, Sidebar, MCP Marketplace and Orchestration panels.
 */
import type { Variants, Transition } from 'framer-motion'

/** Canonical spring — snappy but settled. Used for most enter/layout motion. */
export const SPRING: Transition = { type: 'spring', stiffness: 400, damping: 30 }

/** Canonical spring v2 — slightly softer, premium feel. */
export const SPRING_V2: Transition = { type: 'spring', stiffness: 300, damping: 24 }

/** Softer spring for larger surfaces (panels, modals). */
export const SOFT_SPRING: Transition = { type: 'spring', stiffness: 260, damping: 28 }

/** Softer spring for large surfaces. */
export const SOFT_SPRING_V2: Transition = { type: 'spring', stiffness: 200, damping: 22 }

/** Fade + rise — the default entrance for cards and sections. */
export const fadeUp: Variants = {
  hidden: { opacity: 0, y: 12 },
  show: { opacity: 1, y: 0, transition: { ...SPRING } }
}

/** Fade + rise v2 — default entrance for cards, using the new spring. */
export const fadeUpV2: Variants = {
  hidden: { opacity: 0, y: 16 },
  show: {
    opacity: 1,
    y: 0,
    transition: SPRING_V2,
  },
}

/** Spring-in from slightly scaled-down — for emphasis elements. */
export const springIn: Variants = {
  hidden: { opacity: 0, scale: 0.96, y: 8 },
  show: { opacity: 1, scale: 1, y: 0, transition: { ...SPRING } }
}

/** Spring-in v2 for emphasis. */
export const springInV2: Variants = {
  hidden: { opacity: 0, scale: 0.96, y: 8 },
  show: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: SPRING_V2,
  },
}

/** Pop — for buttons/badges appearing in place. */
export const popIn: Variants = {
  hidden: { opacity: 0, scale: 0.8 },
  show: { opacity: 1, scale: 1, transition: { ...SPRING } },
  exit: { opacity: 0, scale: 0.8, transition: { duration: 0.12 } }
}

/** Pop v2 — for buttons/badges. */
export const popInV2: Variants = {
  hidden: { opacity: 0, scale: 0.8 },
  show: {
    opacity: 1,
    scale: 1,
    transition: SPRING_V2,
  },
  exit: {
    opacity: 0,
    scale: 0.8,
    transition: { duration: 0.1 },
  },
}

/** Container that staggers its children's entrance. Pair with `listItem`. */
export const listStagger: Variants = {
  hidden: {},
  show: {
    transition: { staggerChildren: 0.05, delayChildren: 0.04 }
  }
}

/** Container stagger v2 — for stagger containers. */
export const listStaggerV2: Variants = {
  hidden: {},
  show: {
    transition: {
      staggerChildren: 0.04,
      delayChildren: 0.06,
    },
  },
}

/** Child of a `listStagger` container. */
export const listItem: Variants = {
  hidden: { opacity: 0, y: 10 },
  show: { opacity: 1, y: 0, transition: { ...SPRING } }
}

/** Child of stagger container v2. */
export const listItemV2: Variants = {
  hidden: { opacity: 0, y: 12 },
  show: {
    opacity: 1,
    y: 0,
    transition: SPRING_V2,
  },
}

/** Looping glow pulse — for active/working indicators. */
export const pulseGlow: Variants = {
  rest: { boxShadow: '0 0 0 0 rgba(61, 220, 151, 0)' },
  pulse: {
    boxShadow: [
      '0 0 0 0 rgba(61, 220, 151, 0.0)',
      '0 0 0 6px rgba(61, 220, 151, 0.18)',
      '0 0 0 0 rgba(61, 220, 151, 0.0)'
    ],
    transition: { duration: 1.8, repeat: Infinity, ease: 'easeInOut' }
  }
}

/** Cross-fade slide for switching whole views (use inside AnimatePresence). */
export const viewSwitch: Variants = {
  hidden: { opacity: 0, y: 8 },
  show: { opacity: 1, y: 0, transition: { duration: 0.22, ease: [0.22, 1, 0.36, 1] } },
  exit: { opacity: 0, y: -8, transition: { duration: 0.14, ease: [0.4, 0, 1, 1] } }
}

/** Hover lift props for interactive cards (spread onto a motion element). */
export const hoverLift = {
  whileHover: { y: -2, scale: 1.01 },
  whileTap: { scale: 0.99 },
  transition: SPRING
}

/** Hover lift props v2 — interactive cards with new spring. */
export const hoverLiftV2 = {
  whileHover: { y: -2, scale: 1.01 },
  whileTap: { scale: 0.985 },
  transition: SPRING_V2,
}

/** Onboarding entrance choreography — staggered child entrance. */
export const onboardingStagger: Variants = {
  hidden: {},
  show: {
    transition: {
      staggerChildren: 0.06,
      delayChildren: 0.1,
    },
  },
}

/** Onboarding item entrance. */
export const onboardingItem: Variants = {
  hidden: { opacity: 0, y: 20, scale: 0.98 },
  show: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: {
      type: 'spring',
      stiffness: 260,
      damping: 20,
    },
  },
}

/** Slide up from below — modal entrance */
export const slideUp: Variants = {
  hidden: { opacity: 0, y: 24, scale: 0.97 },
  show: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { type: 'spring', stiffness: 260, damping: 28 }
  },
  exit: {
    opacity: 0,
    y: 12,
    scale: 0.98,
    transition: { duration: 0.18, ease: [0.4, 0, 1, 1] }
  }
}

/** Slide in from right — toast entrance */
export const slideRight: Variants = {
  hidden: { opacity: 0, x: 24, scale: 0.96 },
  show: {
    opacity: 1,
    x: 0,
    scale: 1,
    transition: { type: 'spring', stiffness: 300, damping: 28 }
  },
  exit: {
    opacity: 0,
    x: 24,
    scale: 0.96,
    transition: { duration: 0.2, ease: [0.4, 0, 1, 1] }
  }
}
