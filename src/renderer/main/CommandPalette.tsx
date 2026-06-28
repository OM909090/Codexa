import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import {
  Search,
  ArrowRight,
  Clock,
  LayoutDashboard,
  Code,
  Settings,
  Camera,
  Monitor,
  List,
  Terminal,
  FileText,
  Globe,
  Trash2,
  type LucideIcon,
} from 'lucide-react'

interface Props {
  open: boolean
  onClose: () => void
  onSend: (text: string) => void
}

type CommandCategory = 'recent' | 'navigation' | 'actions' | 'settings' | 'tools'

interface Command {
  id: string
  label: string
  description?: string
  category: CommandCategory
  icon: LucideIcon
  shortcut?: string
  keywords?: string[]
  action: () => void
  enabled?: boolean
  destructive?: boolean
  _score?: number
  _ranges?: [number, number][]
}

function fuzzyMatch(query: string, target: string): { score: number; ranges: [number, number][] } {
  const q = query.toLowerCase()
  const t = target.toLowerCase()
  if (!q) return { score: 1, ranges: [] }

  let qi = 0
  let score = 0
  const ranges: [number, number][] = []
  let lastMatchIdx = -2

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      let s = 10
      if (ti === 0) s += 8
      else if (t[ti - 1] === ' ' || t[ti - 1] === '-') s += 5
      else if (t[ti] === t[ti]!.toUpperCase()) s += 3
      if (ti === lastMatchIdx + 1) s += 2
      score += s
      lastMatchIdx = ti

      const prev = ranges[ranges.length - 1]
      if (prev && prev[1] === ti - 1) {
        prev[1] = ti
      } else {
        ranges.push([ti, ti])
      }
      qi++
    }
  }

  if (qi < q.length) return { score: 0, ranges: [] }
  if (t.length > q.length * 4) score *= 0.6
  return { score: Math.max(score / (t.length * 10), 0.01), ranges }
}

function highlightMatch(text: string, ranges: [number, number][]) {
  if (!ranges.length) return <>{text}</>
  const parts: React.ReactNode[] = []
  let lastIdx = 0
  for (const [start, end] of ranges) {
    if (lastIdx < start) parts.push(<span key={`p${lastIdx}`}>{text.slice(lastIdx, start)}</span>)
    parts.push(<span key={`h${start}`} className="highlight">{text.slice(start, end + 1)}</span>)
    lastIdx = end + 1
  }
  if (lastIdx < text.length) parts.push(<span key={`e${lastIdx}`}>{text.slice(lastIdx)}</span>)
  return <>{parts}</>
}

const CATEGORY_ORDER: CommandCategory[] = ['recent', 'navigation', 'actions', 'settings', 'tools']
const CATEGORY_LABELS: Record<CommandCategory, string> = {
  recent: 'Recent',
  navigation: 'Navigation',
  actions: 'Actions',
  settings: 'Settings',
  tools: 'Tools',
}
const CATEGORY_ICONS: Record<CommandCategory, string> = {
  recent: '↳',
  navigation: '→',
  actions: '⚡',
  settings: '⚙',
  tools: '🔧',
}

const RECENT_KEY = 'codexa:recent-commands'
const MAX_RECENT = 10
const RECENT_EXPIRY = 7 * 24 * 60 * 60 * 1000

function loadRecent(): { id: string; timestamp: number }[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    if (!raw) return []
    const items = JSON.parse(raw) as { id: string; timestamp: number }[]
    const now = Date.now()
    return items.filter((i) => now - i.timestamp < RECENT_EXPIRY).slice(0, MAX_RECENT)
  } catch { return [] }
}

function saveRecent(id: string) {
  const items = loadRecent().filter((i) => i.id !== id)
  items.unshift({ id, timestamp: Date.now() })
  localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, MAX_RECENT)))
}

function clearRecent() {
  localStorage.removeItem(RECENT_KEY)
}

export function CommandPalette({ open, onClose, onSend }: Props) {
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [activeSection, setActiveSection] = useState<CommandCategory | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const commands: Command[] = useMemo(() => {
    const recentItems = loadRecent()
    return [
      ...recentItems.map((r) => ({
        id: r.id,
        label: QUICK_ACTIONS.find((a) => a.id === r.id)?.label ?? r.id,
        description: QUICK_ACTIONS.find((a) => a.id === r.id)?.prompt?.slice(0, 40),
        category: 'recent' as CommandCategory,
        icon: Clock,
        action: () => onSend(QUICK_ACTIONS.find((a) => a.id === r.id)?.prompt ?? r.id),
      })),
      {
        id: 'nav-dashboard',
        label: 'Go to Dashboard',
        category: 'navigation' as CommandCategory,
        icon: LayoutDashboard,
        shortcut: 'Ctrl+1',
        action: () => onSend('__nav:dashboard'),
      },
      {
        id: 'nav-code',
        label: 'Go to Code Workspace',
        category: 'navigation' as CommandCategory,
        icon: Code,
        shortcut: 'Ctrl+2',
        action: () => onSend('__nav:code'),
      },
      {
        id: 'nav-settings',
        label: 'Go to Settings',
        category: 'navigation' as CommandCategory,
        icon: Settings,
        shortcut: 'Ctrl+,',
        action: () => onSend('__nav:settings'),
      },
      {
        id: 'act-screenshot',
        label: 'Take screenshot',
        description: 'Capture what\'s on screen',
        category: 'actions' as CommandCategory,
        icon: Camera,
        shortcut: 'Ctrl+Shift+P',
        action: () => onSend('Take a screenshot and show me what\'s on my screen.'),
      },
      {
        id: 'act-sysinfo',
        label: 'System info',
        description: 'CPU, RAM, disk usage',
        category: 'actions' as CommandCategory,
        icon: Monitor,
        action: () => onSend('Show me system info: CPU, RAM, disk.'),
      },
      {
        id: 'act-apps',
        label: 'List running apps',
        description: 'See what\'s running',
        category: 'actions' as CommandCategory,
        icon: List,
        action: () => onSend('What apps are currently running?'),
      },
      {
        id: 'act-summarise',
        label: 'Summarise clipboard',
        description: 'Read and summarise clipboard content',
        category: 'actions' as CommandCategory,
        icon: FileText,
        shortcut: 'Ctrl+Shift+S',
        action: () => onSend('Read my clipboard and summarise what\'s in it.'),
      },
      {
        id: 'act-browser',
        label: 'Open browser',
        description: 'Launch the web browser',
        category: 'actions' as CommandCategory,
        icon: Globe,
        shortcut: 'Ctrl+Shift+B',
        action: () => onSend('Open the web browser.'),
      },
      {
        id: 'act-code',
        label: 'Write code',
        description: 'Open the code workspace',
        category: 'actions' as CommandCategory,
        icon: Terminal,
        action: () => onSend('I want to write a new program. Open the code workspace.'),
      },
      {
        id: 'act-clear-recent',
        label: 'Clear recent commands',
        description: 'Reset your command history',
        category: 'actions' as CommandCategory,
        icon: Trash2,
        destructive: true,
        action: () => { clearRecent(); onClose() },
      },
    ].map((c) => {
      const base: Command = {
        ...c,
        keywords: [c.description, c.label].filter(Boolean) as string[],
        enabled: true,
      }
      return base
    })
  }, [onSend, onClose])

  const filtered = useMemo(() => {
    if (!query.trim()) {
      if (activeSection) return commands.filter((c) => c.category === activeSection && c.enabled !== false)
      return commands.filter((c) => c.enabled !== false)
    }
    return commands
      .filter((c) => c.enabled !== false)
      .map((c) => {
        const labelMatch = fuzzyMatch(query, c.label)
        const descMatch = c.description ? fuzzyMatch(query, c.description) : { score: 0, ranges: [] }
        const keywordScore = c.keywords?.reduce((best, kw) => {
          const m = fuzzyMatch(query, kw)
          return m.score > best ? m.score : best
        }, 0) ?? 0
        const score = Math.max(labelMatch.score, descMatch.score * 0.8, keywordScore * 0.6)
        return { ...c, _score: score, _ranges: labelMatch.ranges }
      })
      .filter((c) => c._score > 0.15)
      .sort((a, b) => b._score - a._score)
  }, [query, commands, activeSection])

  const grouped = useMemo(() => {
    const map = new Map<CommandCategory, typeof filtered>()
    for (const cmd of filtered) {
      const cat = activeSection ?? cmd.category
      if (activeSection && cmd.category !== activeSection) continue
      if (!map.has(cat)) map.set(cat, [])
      map.get(cat)!.push(cmd)
    }
    const ordered = CATEGORY_ORDER.filter((c) => map.has(c))
    return ordered.map((c) => ({ category: c, items: map.get(c)! }))
  }, [filtered, activeSection])

  const flatItems = useMemo(() => grouped.flatMap((g) => g.items), [grouped])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setSelected(0)
    setActiveSection(null)
    const t = setTimeout(() => inputRef.current?.focus(), 50)
    return () => clearTimeout(t)
  }, [open])

  useEffect(() => {
    setSelected(0)
  }, [query, activeSection])

  useEffect(() => {
    if (!listRef.current) return
    const el = listRef.current.querySelector(`[data-idx="${selected}"]`)
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected])

  const executeCommand = useCallback((cmd: Command) => {
    saveRecent(cmd.id)
    cmd.action()
    onClose()
  }, [onClose])

  const executeFreeText = useCallback(() => {
    if (query.trim()) {
      onSend(query.trim())
      onClose()
    }
  }, [query, onSend, onClose])

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { onClose(); return }
    if (e.key === 'ArrowDown') { e.preventDefault(); setSelected((s) => Math.min(s + 1, flatItems.length - 1)); return }
    if (e.key === 'ArrowUp') { e.preventDefault(); setSelected((s) => Math.max(s - 1, 0)); return }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (flatItems[selected]) {
        executeCommand(flatItems[selected])
      } else if (query.trim()) {
        executeFreeText()
      }
      return
    }
    if (e.key === 'Tab') {
      e.preventDefault()
      const cats = CATEGORY_ORDER.filter((c) => grouped.some((g) => g.category === c))
      if (!cats.length) return
      const curIdx = activeSection ? cats.indexOf(activeSection) : -1
      const nextIdx = e.shiftKey
        ? (curIdx <= 0 ? cats.length - 1 : curIdx - 1)
        : (curIdx + 1) % cats.length
      setActiveSection(cats[nextIdx] ?? null)
      return
    }
  }

  if (!open) return null

  let globalIdx = -1

  return (
    <div className="cp-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Command palette">
      <div className="cp-panel" onClick={(e) => e.stopPropagation()} onKeyDown={onKey}>
        <div className="cp-input-row">
          <Search className="cp-search-icon" width={18} height={18} aria-hidden="true" />
          <input
            ref={inputRef}
            className="cp-input"
            placeholder="Search commands, actions, or type anything…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setSelected(0) }}
            aria-label="Search commands"
            aria-autocomplete="list"
            aria-controls="cp-listbox"
            aria-activedescendant={flatItems[selected] ? `cp-option-${selected}` : undefined}
          />
          <kbd className="cp-esc" onClick={onClose} aria-label="Close">esc</kbd>
        </div>

        <div className="cp-list" id="cp-listbox" ref={listRef} role="listbox" aria-label="Commands">
          {grouped.length === 0 && query.trim() && (
            <div className="cp-empty">
              <Search width={28} height={28} className="empty-icon" />
              <div className="empty-text">No commands found for "{query}"</div>
            </div>
          )}

          {grouped.map((group) => (
            <div key={group.category}>
              <div className="cp-section">{CATEGORY_LABELS[group.category]}</div>
              {group.items.map((cmd) => {
                globalIdx++
                const idx = globalIdx
                const Icon = cmd.icon
                const isSelected = idx === selected
                return (
                  <div
                    key={cmd.id}
                    id={`cp-option-${idx}`}
                    data-idx={idx}
                    className={`cp-item ${isSelected ? 'selected' : ''} ${cmd.destructive ? 'destructive' : ''}`}
                    onMouseEnter={() => setSelected(idx)}
                    onClick={() => executeCommand(cmd)}
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={cmd.enabled === false}
                  >
                    <span className="cp-item-icon-wrap">
                      <Icon width={16} height={16} />
                    </span>
                    <span className="cp-item-label">
                      {query.trim() && cmd._ranges ? highlightMatch(cmd.label, cmd._ranges) : cmd.label}
                    </span>
                    {cmd.description && (
                      <span className="cp-item-desc">{cmd.description}</span>
                    )}
                    {cmd.shortcut && (
                      <span className="cp-item-shortcut">
                        {cmd.shortcut.split('+').map((k, i) => (
                          <kbd key={i}>{k}</kbd>
                        ))}
                      </span>
                    )}
                    <span className="cp-item-category">{CATEGORY_ICONS[cmd.category]}</span>
                  </div>
                )
              })}
            </div>
          ))}

          {query.trim() && flatItems.length > 0 && (
            <>
              <div className="cp-divider" />
              <div
                className={`cp-item cp-send ${selected >= flatItems.length ? 'selected' : ''}`}
                data-idx={flatItems.length}
                onMouseEnter={() => setSelected(flatItems.length)}
                onClick={executeFreeText}
                role="option"
                aria-selected={selected >= flatItems.length}
              >
                <ArrowRight width={16} height={16} className="cp-item-icon-wrap" />
                <span className="cp-item-label">Send: "{query}"</span>
                <kbd className="cp-send-kbd">↵</kbd>
              </div>
            </>
          )}
        </div>

        <div className="cp-footer">
          <span className="hint"><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
          <span className="hint"><kbd>↵</kbd> select</span>
          <span className="hint"><kbd>⇥</kbd> switch section</span>
          <span className="hint"><kbd>esc</kbd> close</span>
        </div>
      </div>
    </div>
  )
}

const QUICK_ACTIONS = [
  { id: 'act-summarise', label: 'Summarise clipboard', prompt: 'Read my clipboard and summarise what\'s in it.' },
  { id: 'act-browser', label: 'Open browser', prompt: 'Open the web browser.' },
  { id: 'act-sysinfo', label: 'System info', prompt: 'Show me system info: CPU, RAM, disk.' },
  { id: 'act-apps', label: 'List running apps', prompt: 'What apps are currently running?' },
  { id: 'act-screenshot', label: 'Take a screenshot', prompt: 'Take a screenshot and show me what\'s on my screen.' },
  { id: 'act-code', label: 'Write code', prompt: 'I want to write a new program. Open the code workspace.' },
]
