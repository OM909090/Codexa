import React, { useEffect, useRef, useState, useCallback } from 'react'
import { useUIStore } from '../../store/uiStore'

interface TerminalLine {
  id: number
  type: 'input' | 'output' | 'error' | 'system'
  content: string
  exitCode?: number
}

const PROMPT = '$ '
const ANSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g
const stripAnsi = (s: string) => s.replace(ANSI_REGEX, '')

export const TerminalPanel: React.FC = () => {
  const toggleTerminal = useUIStore((s) => s.toggleTerminal)
  const projectRoot = useUIStore((s) => s.projectRoot)
  const [lines, setLines] = useState<TerminalLine[]>([
    { id: 0, type: 'system', content: projectRoot ? `Working directory: ${projectRoot}` : 'No project open.' },
  ])
  const [input, setInput] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(-1)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const lineIdRef = useRef(1)

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [lines])

  const addLine = useCallback((type: TerminalLine['type'], content: string, exitCode?: number) => {
    const id = lineIdRef.current++
    setLines((prev) => [...prev, { id, type, content, exitCode }])
  }, [])

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault()
    const cmd = input.trim()
    if (!cmd || busy) return

    addLine('input', `${PROMPT}${cmd}`)
    setHistory((prev) => [...prev, cmd])
    setHistoryIndex(-1)
    setInput('')

    if (!projectRoot) {
      addLine('error', 'No project directory open. Open a folder first.')
      return
    }

    if (cmd === 'clear') {
      setLines([])
      return
    }

    setBusy(true)
    try {
      const result = await window.agentAPI.runTerminalCommand(cmd, projectRoot, 30_000)
      if (result?.success && result.data) {
        const out = stripAnsi((result.data.all || result.data.stdout || '').trim())
        if (out) addLine(result.data.exitCode === 0 ? 'output' : 'error', out, result.data.exitCode)
        if (result.data.exitCode !== 0) addLine('error', `Exit code: ${result.data.exitCode}`)
        if (!out && result.data.exitCode === 0) addLine('output', '(no output)')
      } else {
        addLine('error', result?.error ?? 'Command failed')
      }
    } catch (err: any) {
      addLine('error', `Error: ${err.message}`)
    } finally {
      setBusy(false)
      inputRef.current?.focus()
    }
  }, [input, projectRoot, addLine, busy])

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (history.length > 0) {
        const newIndex = historyIndex === -1 ? history.length - 1 : Math.max(0, historyIndex - 1)
        setHistoryIndex(newIndex)
        setInput(history[newIndex])
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (historyIndex !== -1) {
        const newIndex = historyIndex + 1
        if (newIndex >= history.length) {
          setHistoryIndex(-1)
          setInput('')
        } else {
          setHistoryIndex(newIndex)
          setInput(history[newIndex])
        }
      }
    } else if (e.key === 'l' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      setLines([])
    } else if (e.key === 'c' && e.ctrlKey) {
      e.preventDefault()
      addLine('input', `${PROMPT}${input}^C`)
      setInput('')
    }
  }, [history, historyIndex, addLine, input])

  return (
    <div className="flex flex-col h-full bg-[#0c0c0c]">
      <div className="flex items-center h-[28px] px-2 bg-[var(--bg-sidebar)] border-b border-[var(--border-default)]">
        <span className="text-[11px] text-[var(--text-muted)] uppercase tracking-wider font-medium">Terminal</span>
        {busy && <span className="ml-2 text-[10px] text-[var(--accent-yellow)]">● running</span>}
        <div className="flex-1" />
        <button
          onClick={() => setLines([])}
          className="px-2 h-[20px] text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          title="Clear (Ctrl+L)"
        >
          clear
        </button>
        <button
          onClick={toggleTerminal}
          className="w-5 h-5 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          ✕
        </button>
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto p-2 font-mono text-[12px] cursor-text">
        {lines.map((line) => (
          <div
            key={line.id}
            className={`whitespace-pre-wrap break-all ${
              line.type === 'input' ? 'text-[var(--text-primary)]' :
              line.type === 'error' ? 'text-[var(--accent-red)]' :
              line.type === 'system' ? 'text-[var(--text-muted)] italic' :
              'text-[var(--text-secondary)]'
            }`}
          >
            {line.content}
            {line.exitCode !== undefined && line.exitCode !== 0 && (
              <span className="text-[var(--accent-red)] text-[10px] ml-2">[exit {line.exitCode}]</span>
            )}
          </div>
        ))}
        <form onSubmit={handleSubmit} className="flex items-center">
          <span className="text-[var(--accent-blue)]">{PROMPT}</span>
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            className="flex-1 bg-transparent outline-none text-[var(--text-primary)] font-mono text-[12px] ml-1"
            autoFocus
            spellCheck={false}
            disabled={busy}
            placeholder={busy ? 'running…' : ''}
          />
        </form>
      </div>
    </div>
  )
}
