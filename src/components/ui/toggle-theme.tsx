'use client'

import { MonitorCogIcon, MoonStarIcon, SunIcon } from 'lucide-react'
import { motion } from 'framer-motion'
import { cn } from '@/lib/utils'

const THEME_OPTIONS = [
  { icon: MonitorCogIcon, value: 'system' as const },
  { icon: SunIcon, value: 'light' as const },
  { icon: MoonStarIcon, value: 'dark' as const },
]

interface ToggleThemeProps {
  theme: 'system' | 'light' | 'dark'
  onThemeChange: (theme: 'system' | 'light' | 'dark') => void
}

export function ToggleTheme({ theme, onThemeChange }: ToggleThemeProps) {
  const currentIndex = THEME_OPTIONS.findIndex((o) => o.value === theme)

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault()
      const nextIndex = (currentIndex + 1) % THEME_OPTIONS.length
      onThemeChange(THEME_OPTIONS[nextIndex].value)
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault()
      const prevIndex = (currentIndex - 1 + THEME_OPTIONS.length) % THEME_OPTIONS.length
      onThemeChange(THEME_OPTIONS[prevIndex].value)
    }
  }

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.3 }}
      className="bg-muted/80 inline-flex items-center overflow-hidden rounded-md border"
      role="radiogroup"
      onKeyDown={handleKeyDown}
    >
      {THEME_OPTIONS.map((option) => (
        <button
          key={option.value}
          className={cn(
            'relative flex size-7 cursor-pointer items-center justify-center rounded-md transition-all',
            theme === option.value
              ? 'text-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
          role="radio"
          aria-checked={theme === option.value}
          aria-label={`Switch to ${option.value} theme`}
          onClick={() => onThemeChange(option.value)}
        >
          {theme === option.value && (
            <motion.div
              layoutId="theme-option"
              transition={{ type: 'spring', bounce: 0.1, duration: 0.75 }}
              className="border-muted-foreground/50 absolute inset-0 rounded-md border"
            />
          )}
          <option.icon className="size-3.5" />
        </button>
      ))}
    </motion.div>
  )
}
