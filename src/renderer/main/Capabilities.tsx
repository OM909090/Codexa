import { motion } from 'framer-motion'
import {
  ArrowRight,
  Globe,
  Monitor,
  FolderCode,
  Search,
  Mic,
  Blocks,
  Bot,
  Code2,
  Inspect,
  GitBranch,
  Bug,
  Rocket,
  MessageSquare,
  type LucideIcon
} from 'lucide-react'
import { onboardingStagger, onboardingItem } from './motion'

interface QuickStart {
  icon: LucideIcon
  label: string
  prompt: string
  accent: string
}

const QUICK_STARTS: QuickStart[] = [
  { icon: GitBranch,     label: 'Explain the structure of my project', prompt: 'Explain the structure of my project', accent: 'teal' },
  { icon: Search,        label: 'Find every TODO in this codebase',    prompt: 'Find every TODO in this codebase',          accent: 'violet' },
  { icon: Rocket,        label: "What's new in React 19?",             prompt: "What's new in React 19?",                  accent: 'amber' },
  { icon: Monitor,       label: 'Take a screenshot of my desktop',     prompt: 'Take a screenshot of my desktop',          accent: 'magenta' },
  { icon: Bug,           label: 'Run the tests and summarise failures',prompt: 'Run the tests and summarise failures',     accent: 'teal' },
  { icon: MessageSquare, label: 'Draft a release note from recent commits', prompt: 'Draft a release note from recent commits', accent: 'violet' },
]

interface Capability {
  icon: LucideIcon
  label: string
  group: 'see' | 'act' | 'extend'
}

const CAPABILITIES: Capability[] = [
  { icon: Globe,        label: 'Browse',  group: 'see' },
  { icon: Monitor,      label: 'Screen',  group: 'see' },
  { icon: FolderCode,   label: 'Files',   group: 'see' },
  { icon: Search,       label: 'Search',  group: 'see' },
  { icon: Mic,          label: 'Voice',   group: 'act' },
  { icon: Code2,        label: 'Code',    group: 'act' },
  { icon: Inspect,      label: 'Inspect', group: 'act' },
  { icon: Bot,          label: 'Agents',  group: 'extend' },
  { icon: Blocks,       label: 'MCP',     group: 'extend' },
]

interface Props {
  onQuickAction?: (prompt: string) => void
}

export function Capabilities({ onQuickAction }: Props) {
  return (
    <motion.div
      className="onboarding"
      variants={onboardingStagger}
      initial="hidden"
      animate="show"
    >
      {/* Brand mark — a soft aurora glyph, not an emoji */}
      <motion.div className="onboarding__mark" variants={onboardingItem}>
        <svg width="44" height="44" viewBox="0 0 44 44" fill="none" aria-hidden>
          <defs>
            <linearGradient id="cdx-onb-grad" x1="0" y1="0" x2="44" y2="44" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="var(--cdx-accent-400)" />
              <stop offset="0.55" stopColor="var(--cdx-violet-500)" />
              <stop offset="1" stopColor="var(--cdx-magenta-500)" />
            </linearGradient>
          </defs>
          <path
            d="M22 6l3.6 9.6L36 19l-10.4 3.4L22 32l-3.6-9.6L8 19l10.4-3.4z"
            fill="url(#cdx-onb-grad)"
            opacity="0.95"
          />
        </svg>
      </motion.div>

      {/* Title */}
      <motion.h1 className="onboarding__title" variants={onboardingItem}>
        What can I help you build?
      </motion.h1>

      {/* Subtitle */}
      <motion.p className="onboarding__subtitle" variants={onboardingItem}>
        Your AI partner that sees your code, controls your desktop, and runs
        agents in parallel. Pick a quick start or type your own below.
      </motion.p>

      {/* Quick start grid — 2x3, roomy cards instead of cramped rows */}
      <motion.div className="onboarding__quickstart" variants={onboardingItem}>
        {QUICK_STARTS.map((qs) => {
          const Icon = qs.icon
          return (
            <motion.button
              key={qs.label}
              type="button"
              className={`onboarding__quickstart-item onboarding__quickstart-item--${qs.accent}`}
              variants={onboardingItem}
              onClick={() => onQuickAction?.(qs.prompt)}
              whileHover={{ y: -2 }}
              whileTap={{ scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 360, damping: 26 }}
            >
              <span className="onboarding__quickstart-icon" aria-hidden>
                <Icon size={16} strokeWidth={1.8} />
              </span>
              <span className="onboarding__quickstart-text">{qs.label}</span>
              <span className="onboarding__quickstart-arrow" aria-hidden>
                <ArrowRight size={14} />
              </span>
            </motion.button>
          )
        })}
      </motion.div>

      {/* Capability pills */}
      <motion.div className="onboarding__capabilities" variants={onboardingItem}>
        {CAPABILITIES.map((cap) => {
          const Icon = cap.icon
          return (
            <motion.span className={`onboarding__capability onboarding__capability--${cap.group}`} key={cap.label} variants={onboardingItem}>
              <Icon size={13} strokeWidth={1.8} />
              {cap.label}
            </motion.span>
          )
        })}
      </motion.div>
    </motion.div>
  )
}