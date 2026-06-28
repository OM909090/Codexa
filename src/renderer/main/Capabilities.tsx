import { motion } from 'framer-motion'
import {
  ArrowRight,
  Globe,
  Monitor,
  FolderCode,
  Search,
  Inspect,
  Mic,
  Blocks,
  Bot,
  Code2,
  type LucideIcon
} from 'lucide-react'
import { onboardingStagger, onboardingItem } from './motion'

interface QuickStart {
  icon: string
  text: string
  prompt: string
}

const QUICK_STARTS: QuickStart[] = [
  { icon: '📁', text: '"Explain the structure of my project"', prompt: 'Explain the structure of my project' },
  { icon: '🔍', text: '"Find all TODO comments in my codebase"', prompt: 'Find all TODO comments in my codebase' },
  { icon: '🌐', text: '"What\'s new in React 19?"', prompt: "What's new in React 19?" },
  { icon: '🖥️', text: '"Take a screenshot of my desktop"', prompt: 'Take a screenshot of my desktop' },
]

interface Capability {
  icon: LucideIcon
  label: string
}

const CAPABILITIES: Capability[] = [
  { icon: Globe, label: 'Browse' },
  { icon: Monitor, label: 'Screen' },
  { icon: FolderCode, label: 'Files' },
  { icon: Search, label: 'Search' },
  { icon: Mic, label: 'Voice' },
  { icon: Blocks, label: 'MCP' },
  { icon: Bot, label: 'Agents' },
  { icon: Code2, label: 'Code' },
  { icon: Inspect, label: 'Inspect' },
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
      {/* Icon */}
      <motion.div className="onboarding__icon" variants={onboardingItem}>
        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />
        </svg>
      </motion.div>

      {/* Title */}
      <motion.h1 className="onboarding__title" variants={onboardingItem}>
        Welcome to Codexa
      </motion.h1>

      {/* Subtitle */}
      <motion.p className="onboarding__subtitle" variants={onboardingItem}>
        Your AI assistant that can see, think, and build for you.
        Type a message below or try one of these quick starts.
      </motion.p>

      {/* Quick start actions */}
      <motion.div className="onboarding__quickstart" variants={onboardingItem}>
        <div className="onboarding__quickstart-label">Try it now</div>
        {QUICK_STARTS.map((qs) => (
          <motion.div
            key={qs.text}
            className="onboarding__quickstart-item"
            variants={onboardingItem}
            onClick={() => onQuickAction?.(qs.prompt)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onQuickAction?.(qs.prompt)
              }
            }}
            role="button"
            tabIndex={0}
            aria-label={`Try: ${qs.text}`}
          >
            <span className="onboarding__quickstart-icon" aria-hidden="true">{qs.icon}</span>
            <span className="onboarding__quickstart-text">{qs.text}</span>
            <span className="onboarding__quickstart-arrow">
              <ArrowRight size={14} />
            </span>
          </motion.div>
        ))}
      </motion.div>

      {/* Capability pills */}
      <motion.div className="onboarding__capabilities" variants={onboardingItem}>
        {CAPABILITIES.map((cap) => {
          const Icon = cap.icon
          return (
            <motion.span className="onboarding__capability" key={cap.label} variants={onboardingItem}>
              <Icon size={14} strokeWidth={1.8} />
              {cap.label}
            </motion.span>
          )
        })}
      </motion.div>
    </motion.div>
  )
}
