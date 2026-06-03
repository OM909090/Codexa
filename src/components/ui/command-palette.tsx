import { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { motion, AnimatePresence } from 'framer-motion'
import { Search, ArrowRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { getCommands, type Command } from '@/lib/commands'

const categoryColors: Record<string, string> = {
  file: '#58a6ff',
  edit: '#3fb950',
  view: '#bc8cff',
  agent: '#f0883e',
  terminal: '#39c5cf',
  git: '#f85149',
  project: '#d2a8ff',
}

export function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [allCommands, setAllCommands] = useState<Command[]>([])
  const inputRef = useRef<HTMLInputElement>(null)

  const filteredCommands = allCommands.filter((cmd) => {
    if (!query.trim()) return true
    const q = query.toLowerCase()
    return (
      cmd.label.toLowerCase().includes(q) ||
      cmd.description.toLowerCase().includes(q) ||
      cmd.category.toLowerCase().includes(q)
    )
  })

  const selectedCommand = filteredCommands.length > 0 ? filteredCommands[selectedIndex % filteredCommands.length] : undefined

  const selectedCommandRef = useRef(selectedCommand)
  const filteredCountRef = useRef(filteredCommands.length)

  useEffect(() => {
    selectedCommandRef.current = selectedCommand
    filteredCountRef.current = filteredCommands.length
  })

  const execute = useCallback(
    (cmd: Command) => {
      setOpen(false)
      setQuery('')
      setTimeout(() => cmd.action(), 50)
    },
    [],
  )

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === 'p') {
        e.preventDefault()
        setOpen((prev) => !prev)
      }
      if (e.key === 'Escape' && open) {
        e.preventDefault()
        setOpen(false)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [open])

  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAllCommands(getCommands())
      inputRef.current?.focus()
    }
    setQuery('')
    setSelectedIndex(0)
  }, [open])

  useEffect(() => {
    if (open) {
      const handler = (e: KeyboardEvent) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setSelectedIndex((i) => (i + 1) % Math.max(1, filteredCountRef.current))
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          setSelectedIndex((i) => (i - 1 + filteredCountRef.current) % Math.max(1, filteredCountRef.current))
        } else if (e.key === 'Enter') {
          e.preventDefault()
          if (selectedCommandRef.current) execute(selectedCommandRef.current)
        }
      }
      window.addEventListener('keydown', handler)
      return () => window.removeEventListener('keydown', handler)
    }
  }, [open, execute])

  return createPortal(
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.1 }}
            className="fixed inset-0 bg-black/60 z-[100]"
            onClick={() => setOpen(false)}
          />
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: -20 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -20 }}
            transition={{ duration: 0.15 }}
            className="fixed top-[20%] left-1/2 -translate-x-1/2 z-[101] w-[560px] max-w-[95vw] bg-[#161b22] border border-border rounded-xl shadow-2xl overflow-hidden"
          >
            {/* Search Input */}
            <div className="flex items-center gap-2 px-3 py-2.5 border-b border-border">
              <Search className="size-4 text-muted-foreground shrink-0" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setSelectedIndex(0)
                }}
                placeholder="Type a command..."
                className="flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
            </div>

            {/* Results */}
            <div className="max-h-[320px] overflow-y-auto p-1.5">
              {filteredCommands.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                  No commands found
                </div>
              ) : (
                filteredCommands.map((cmd, i) => {
                  const isSelected = i === selectedIndex % filteredCommands.length
                  return (
                    <button
                      key={cmd.id}
                      className={cn(
                        'w-full flex items-center gap-3 px-3 py-2 rounded-lg text-left transition-colors',
                        isSelected
                          ? 'bg-accent text-foreground'
                          : 'hover:bg-accent/50 text-foreground/80',
                      )}
                      onClick={() => execute(cmd)}
                      onMouseEnter={() => setSelectedIndex(i)}
                    >
                      <div
                        className="size-2 rounded-full shrink-0"
                        style={{ backgroundColor: categoryColors[cmd.category] ?? '#6e7681' }}
                      />
                      <div className="flex-1 min-w-0">
                        <div className="text-[13px] font-medium truncate">{cmd.label}</div>
                        <div className="text-[11px] text-muted-foreground truncate">
                          {cmd.description}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {cmd.shortcut && (
                          <kbd className="text-[10px] px-1.5 py-0.5 rounded bg-muted border border-border text-muted-foreground font-mono">
                            {cmd.shortcut}
                          </kbd>
                        )}
                        {isSelected && <ArrowRight className="size-3 text-muted-foreground" />}
                      </div>
                    </button>
                  )
                })
              )}
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>,
    document.body,
  )
}
