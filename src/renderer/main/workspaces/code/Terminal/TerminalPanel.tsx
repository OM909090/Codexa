import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { useProjectStore } from '../stores/projectStore'
import { Plus, Check } from '../../../icons'

import '@xterm/xterm/css/xterm.css'

interface TermSession {
  id: string
  label: string
  term: Terminal
  fit: FitAddon
}

export function TerminalPanel() {
  const { root } = useProjectStore()
  const containerRef = useRef<HTMLDivElement>(null)
  const sessionsRef = useRef<TermSession[]>([])
  const cleanupRefs = useRef<Map<string, () => void>>(new Map())
  const [activeId, setActiveId] = useState<string>('')
  const [sessionLabels, setSessionLabels] = useState<{ id: string; label: string }[]>([])
  const [ptyMode, setPtyMode] = useState<'pty' | 'shell' | null>(null)
  const [banner, setBanner] = useState<string | null>(null)

  const createSession = useCallback(async (id: string) => {
    if (sessionsRef.current.find((s) => s.id === id)) return

    const term = new Terminal({
      theme: {
        background: '#040b0f',
        foreground: '#c8d4d4',
        cursor: '#5fbfc7',
        selectionBackground: 'rgba(95, 191, 199, 0.2)',
        black: '#1a1a1a',
        red: '#f38ba8',
        green: '#a6e3a1',
        yellow: '#f9e2af',
        blue: '#89b4fa',
        magenta: '#cba6f7',
        cyan: '#94e2d5',
        white: '#bac2de'
      },
      fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      fontSize: 13,
      cursorBlink: true,
      allowTransparency: true
    })

    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon())

    if (containerRef.current) {
      term.open(containerRef.current)
      fit.fit()
    }

    await window.codexa.createTerminal(id, root ?? undefined)

    term.onData((data) => {
      window.codexa.terminalInput(id, data)
    })

    const off = window.codexa.onTerminalOutput(({ id: outId, data }) => {
      if (outId === id) term.write(data)
    })

    const session: TermSession = { id, label: id, term, fit }
    sessionsRef.current.push(session)
    setActiveId(id)
    setSessionLabels(sessionsRef.current.map((s) => ({ id: s.id, label: s.label })))

    const observer = new ResizeObserver(() => {
      fit.fit()
      window.codexa.terminalResize(id, term.cols, term.rows)
    })
    if (containerRef.current) observer.observe(containerRef.current)

    const cleanup = () => { off(); observer.disconnect() }
    cleanupRefs.current.set(id, cleanup)
    return cleanup
  }, [root])

  useEffect(() => {
    const cleanups = cleanupRefs.current
    const sessions = sessionsRef.current
    void window.codexa.getTerminalStatus().then((s) => {
      setPtyMode(s.mode)
      if (!s.interactive) setBanner('Shell fallback — interactive TUIs (vim, htop) won\'t work. Rebuild node-pty for full PTY support.')
    })
    void createSession('main')
    return () => {
      for (const cleanup of cleanups.values()) cleanup()
      cleanups.clear()
      for (const s of sessions) {
        window.codexa.killTerminal(s.id)
        s.term.dispose()
      }
      sessions.length = 0
    }
  }, [createSession])

  function switchSession(id: string) {
    const session = sessionsRef.current.find((s) => s.id === id)
    if (!session || !containerRef.current) return

    containerRef.current.innerHTML = ''
    session.term.open(containerRef.current)
    session.fit.fit()
    setActiveId(id)
  }

  async function newSession() {
    const id = `term-${Date.now().toString(36)}`
    await createSession(id)
  }

  function closeSession(id: string) {
    const idx = sessionsRef.current.findIndex((s) => s.id === id)
    if (idx < 0) return
    const cleanup = cleanupRefs.current.get(id)
    if (cleanup) {
      cleanup()
      cleanupRefs.current.delete(id)
    }
    const session = sessionsRef.current[idx]
    if (!session) return
    window.codexa.killTerminal(id)
    session.term.dispose()
    sessionsRef.current.splice(idx, 1)
    setSessionLabels(sessionsRef.current.map((s) => ({ id: s.id, label: s.label })))
    if (activeId === id && sessionsRef.current.length > 0) {
      const first = sessionsRef.current[0]
      if (first) switchSession(first.id)
    }
  }

  return (
    <div className="terminal-panel">
      <div className="terminal-tabs" role="tablist" aria-label="Terminal sessions">
        {sessionLabels.map((s) => (
          <div
            key={s.id}
            className={`ttab ${s.id === activeId ? 'active' : ''}`}
            onClick={() => switchSession(s.id)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchSession(s.id) } }}
            role="tab"
            aria-selected={s.id === activeId}
            aria-label={`Terminal ${s.label}`}
            tabIndex={0}
          >
            <span className="ttab-label">{s.label}</span>
            {sessionsRef.current.length > 1 && (
              <button
                className="ttab-close"
                onClick={(e) => { e.stopPropagation(); closeSession(s.id) }}
                aria-label={`Close terminal ${s.label}`}
              >
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
          </div>
        ))}
        <button className="ttab-new" onClick={newSession} title="New terminal" aria-label="New terminal session">
          <Plus width={13} height={13} />
        </button>
        <div className="ttab-spacer" />
        <span className={`ttab-mode ${ptyMode === 'pty' ? 'pty' : 'shell'}`} title={banner ?? ''} aria-label={`Terminal mode: ${ptyMode ?? 'unknown'}`}>
          {ptyMode === 'pty' ? <><Check width={11} height={11} /> pty</> : 'shell'}
        </span>
      </div>
      {banner && <div className="terminal-banner">{banner}</div>}
      <div ref={containerRef} className="terminal-container" />
    </div>
  )
}
