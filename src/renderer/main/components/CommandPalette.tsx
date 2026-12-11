import { useEffect, useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Search, CornerDownLeft, type LucideIcon } from 'lucide-react'
import { TRANSITION_FAST } from '../lib/motion'
import './CommandPalette.css'

export type CommandCategory = 'navigation' | 'actions' | 'settings' | 'tools'

export interface Command {
  id: string
  label: string
  description?: string
  category: CommandCategory
  icon: LucideIcon
  shortcut?: string
  keywords?: string[]
  destructive?: boolean
  action: () => void
}

interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  commands: Command[]
  onFreeText?: (text: string) => void
}

const CATEGORY_ORDER: CommandCategory[] = ['navigation', 'actions', 'tools', 'settings']
const CATEGORY_LABEL: Record<CommandCategory, string> = {
  navigation: 'Navigation',
  actions: 'Actions',
  tools: 'Tools',
  settings: 'Settings'
}

/** Lightweight subsequence fuzzy score; higher is better, 0 = no match. */
function fuzzyScore(query: string, target: string): number {
  if (!query) return 1
  const q = query.toLowerCase()
  const t = target.toLowerCase()
  let qi = 0
  let score = 0
  let streak = 0
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      streak += 1
      score += 1 + streak
      if (ti === 0 || t[ti - 1] === ' ' || t[ti - 1] === '-') score += 3
      qi++
    } else {
      streak = 0
    }
  }
  return qi === q.length ? score : 0
}

export function CommandPalette({ open, onClose, commands, onFreeText }: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  // The element focused before the palette opened, so focus can be RESTORED to
  // it on close (otherwise focus is lost to <body> and keyboard users are
  // stranded).
  const prevFocusRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (open) {
      prevFocusRef.current = document.activeElement as HTMLElement | null
      setQuery('')
      setSelected(0)
      const t = window.setTimeout(() => inputRef.current?.focus(), 40)
      return () => {
        window.clearTimeout(t)
        prevFocusRef.current?.focus?.()
      }
    }
    return undefined
  }, [open])

  const filtered = useMemo(() => {
    const q = query.trim()
    const scored = commands
      .map((c) => ({
        c,
        score: Math.max(fuzzyScore(q, c.label), ...(c.keywords ?? []).map((k) => fuzzyScore(q, k)))
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.c)
    return scored
  }, [query, commands])

  const hasFreeText = Boolean(onFreeText && query.trim())
  const flat = useMemo(() => {
    const list: Command[] = []
    for (const cat of CATEGORY_ORDER) list.push(...filtered.filter((c) => c.category === cat))
    return list
  }, [filtered])

  const total = flat.length + (hasFreeText ? 1 : 0)

  const run = (idx: number) => {
    if (hasFreeText && idx === flat.length) {
      onFreeText?.(query.trim())
    } else {
      flat[idx]?.action()
    }
    onClose()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelected((s) => (total ? (s + 1) % total : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelected((s) => (total ? (s - 1 + total) % total : 0))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(selected)
    } else if (e.key === 'Tab') {
      // Focus trap: keep Tab within the dialog so focus can't escape behind the
      // modal backdrop (which would break Esc/arrow handling and lose the user).
      const root = dialogRef.current
      if (!root) return
      const focusables = Array.from(
        root.querySelectorAll<HTMLElement>('button, input, [href], [tabindex]:not([tabindex="-1"])')
      ).filter((el) => !el.hasAttribute('disabled'))
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (!first || !last) return
      const activeEl = document.activeElement as HTMLElement | null
      if (e.shiftKey && (!activeEl || !root.contains(activeEl) || activeEl === first)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && (!activeEl || !root.contains(activeEl) || activeEl === last)) {
        e.preventDefault()
        first.focus()
      }
    }
  }

  let runningIndex = -1

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="cdx-cmd__backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={TRANSITION_FAST}
          onMouseDown={onClose}
        >
          <motion.div
            ref={dialogRef}
            className="cdx-cmd cdx-glow-field"
            role="dialog"
            aria-modal="true"
            aria-label="Command palette"
            initial={{ opacity: 0, scale: 0.96, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -8 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={onKeyDown}
          >
            <div className="cdx-cmd__input-row">
              <Search size={17} className="cdx-cmd__search-icon" />
              <input
                ref={inputRef}
                className="cdx-cmd__input"
                placeholder="Search commands, or type anything…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setSelected(0)
                }}
                aria-label="Command query"
              />
              <button className="cdx-cmd__esc" onClick={onClose}>
                esc
              </button>
            </div>

            <div className="cdx-cmd__results">
              {CATEGORY_ORDER.map((cat) => {
                const items = filtered.filter((c) => c.category === cat)
                if (items.length === 0) return null
                return (
                  <div key={cat} className="cdx-cmd__section">
                    <div className="cdx-cmd__section-label">{CATEGORY_LABEL[cat]}</div>
                    {items.map((c) => {
                      runningIndex += 1
                      const idx = runningIndex
                      const Icon = c.icon
                      return (
                        <button
                          key={c.id}
                          className={`cdx-cmd__item ${idx === selected ? 'selected' : ''} ${
                            c.destructive ? 'danger' : ''
                          }`}
                          onMouseEnter={() => setSelected(idx)}
                          onClick={() => run(idx)}
                        >
                          <span className="cdx-cmd__item-icon">
                            <Icon size={15} />
                          </span>
                          <span className="cdx-cmd__item-label">{c.label}</span>
                          {c.description && <span className="cdx-cmd__item-desc">{c.description}</span>}
                          {c.shortcut && <kbd className="cdx-cmd__item-kbd">{c.shortcut}</kbd>}
                        </button>
                      )
                    })}
                  </div>
                )
              })}

              {hasFreeText && (
                <div className="cdx-cmd__section">
                  <div className="cdx-cmd__section-label">Send</div>
                  <button
                    className={`cdx-cmd__item ${selected === flat.length ? 'selected' : ''}`}
                    onMouseEnter={() => setSelected(flat.length)}
                    onClick={() => run(flat.length)}
                  >
                    <span className="cdx-cmd__item-icon">
                      <CornerDownLeft size={15} />
                    </span>
                    <span className="cdx-cmd__item-label">Send “{query.trim()}”</span>
                    <kbd className="cdx-cmd__item-kbd">↵</kbd>
                  </button>
                </div>
              )}

              {total === 0 && <div className="cdx-cmd__empty">No matching commands</div>}
            </div>

            <div className="cdx-cmd__footer">
              <span>
                <kbd>↑↓</kbd> navigate
              </span>
              <span>
                <kbd>↵</kbd> select
              </span>
              <span>
                <kbd>esc</kbd> close
              </span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
