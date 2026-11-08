import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, X, TerminalSquare } from 'lucide-react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'
import './TerminalTabs.css'
interface Tab {
  key: number
  /** PTY id assigned by the backend; null until spawn resolves. */
  termId: string | null
  status: 'starting' | 'running' | 'exited' | 'failed'
  exitCode?: number
  cwd?: string
  title?: string
  /** Frames that arrived before the spawn resolved — replayed once it does. */
  pending: Array<{ id: string; data: string }>
}
const MAX_TABS = 8
const MAX_PENDING = 200
const EXIT_MARKER = /\[process exited: ([0-9\-]+)\]/

/**
 * Multi-tab PTY terminal for the Code workspace.
 *
 * ONE `timing:terminal:data` subscription for the whole component, fanned
 * out by PTY id — the backend broadcasts every PTY's output to every
 * window, so each tab needs to filter by its own id. One xterm per tab.
 * Tabs keep their PTYs alive while hidden; closing kills the PTY.
 */
export function TerminalTabs({ cwd }: { cwd?: string }) {
  const [tabs, setTabs] = useState<Tab[]>([])
  const [activeKey, setActiveKey] = useState<number>(1)
  const seqRef = useRef(0)
  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const hostsRef = useRef(new Map<number, HTMLDivElement>())
  const termsRef = useRef(new Map<number, { term: Terminal; fit: FitAddon }>())
  // Create exactly one tab on mount.
  useEffect(() => {
    if (!hasBridge) return
    seqRef.current += 1
    setTabs([{ key: seqRef.current, termId: null, status: 'starting', cwd, pending: [] }])
    setActiveKey(seqRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Latest-tab ref for the single data subscription.
  const byTermId = useCallback((id: string | null | undefined): Tab | undefined => {
    if (!id) return undefined
    return tabsRef.current.find((t) => t.termId === id)
  }, [])
  // SINGLE subscription, fanout by PTY id.
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onTerminalData((payload) => {
      const tab = byTermId(payload.id)
      if (!tab) {
        // Not yet spawned: buffer into the starting tab whose id is pending? No —
        // frames carry a definitive id; only buffer into the tab IN WAITING for it.
        setTabs((prev) => {
          if (prev.length === 0) return prev
          const waiting = prev.find((t) => t.termId === null)
          if (!waiting) return prev
          if (waiting.pending.length >= MAX_PENDING) return prev
          return prev.map((t) => (t.key === waiting.key ? { ...t, pending: [...t.pending, payload] } : t))
        })
        return
      }
      const term = termsRef.current.get(tab.key)?.term
      if (!term) return
      // Detect the backend's exit marker.
      const m = EXIT_MARKER.exec(payload.data)
      if (m) {
        const code = Number(m[1])
        setTabs((prev) => prev.map((t) => (t.key === tab.key ? { ...t, status: 'exited', exitCode: Number.isFinite(code) ? code : undefined } : t)))
      }
      term.write(payload.data)
    })
    return () => unsub?.()
  }, [hasBridge, byTermId])
  // Spawn PTYs for tabs that need one.
  useEffect(() => {
    if (!hasBridge) return
    for (const tab of tabs) {
      if (tab.termId !== null || tab.status !== 'starting') continue
      void codexa
        .createTerminal(tab.cwd)
        .then(({ id }) => {
          setTabs((prev) => prev.map((t) => (t.key === tab.key ? { ...t, termId: id, status: 'running', pending: t.pending.filter((p) => p.id === id) } : t)))
          // Flush frames buffered under this id while we waited for the id.
          const term = termsRef.current.get(tab.key)?.term
          if (term) {
            for (const p of tabsRef.current.find((t) => t.key === tab.key)?.pending ?? []) {
              if (p.id === id) term.write(p.data)
            }
            setTabs((prev) => prev.map((t) => (t.key === tab.key ? { ...t, pending: [] } : t)))
          }
          term?.onData((data) => { void codexa.sendTerminalInput(id, data) })
          term?.onResize(({ cols, rows }) => { void codexa.resizeTerminal(id, cols, rows) })
          if (term) void codexa.resizeTerminal(id, term.cols, term.rows)
        })
        .catch(() => {
          setTabs((prev) => prev.map((t) => (t.key === tab.key ? { ...t, status: 'failed', pending: [] } : t)))
        })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, hasBridge])
  // Mount an xterm per tab (create if missing, dispose if tab removed).
  useEffect(() => {
    if (!hasBridge) return
    const liveKeys = new Set(tabs.map((t) => t.key))
    for (const [key, inst] of termsRef.current) {
      if (!liveKeys.has(key)) { inst.term.dispose(); termsRef.current.delete(key) }
    }
    for (const tab of tabs) {
      if (termsRef.current.has(tab.key)) continue
      const host = hostsRef.current.get(tab.key)
      if (!host) continue
      const term = new Terminal({
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 12,
        cursorBlink: true,
        theme: { background: '#0f1117', foreground: '#c9d1d9' },
        allowProposedApi: true
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.open(host)
      try { fit.fit() } catch (err) { swallow(err, 'ui.terminal_fit_failed', { phase: 'mount' }) }
      termsRef.current.set(tab.key, { term, fit })
      const ro = new ResizeObserver(() => { try { fit.fit() } catch { /* hidden */ } })
      ro.observe(host)
    }
    // Ctrl+PageUp/Down to cycle.
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey) return
      if (e.key !== 'PageDown' && e.key !== 'PageUp') return
      e.preventDefault()
      if (tabsRef.current.length === 0) return
      const idx = tabsRef.current.findIndex((t) => t.key === activeKey)
      const dir = e.key === 'PageDown' ? 1 : -1
      const next = tabsRef.current[(idx + dir + tabsRef.current.length) % tabsRef.current.length]
      if (next) setActiveKey(next.key)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, hasBridge, activeKey])
  const addTab = useCallback(() => {
    setTabs((prev) => {
      if (prev.length >= MAX_TABS) return prev
      seqRef.current += 1
      const key = seqRef.current
      // Activate the new tab immediately (covers the case where all tabs were closed).
      setActiveKey(key)
      return [...prev, { key, termId: null, status: 'starting', cwd, pending: [] }]
    })
  }, [cwd])
  const closeTab = useCallback((key: number) => {
    setTabs((prev) => {
      const tab = prev.find((t) => t.key === key)
      if (tab?.termId) void codexa.killTerminal(tab.termId)
      const inst = termsRef.current.get(key)
      if (inst) { inst.term.dispose(); termsRef.current.delete(key) }
      const next = prev.filter((t) => t.key !== key)
      if (key === activeKey && next.length > 0) setActiveKey(next[next.length - 1]!.key)
      if (next.length === 0) setActiveKey(0)
      return next
    })
  }, [activeKey])
  return (
    <div className="cdx-termtabs">
      <div className="cdx-termtabs__bar" role="tablist" aria-label="Terminal tabs">
        {tabs.map((tab) => {
          const isActive = tab.key === activeKey
          return (
            <div key={tab.key} className={`cdx-termtabs__tab${isActive ? ' active' : ''}`} role="tab" aria-selected={isActive}>
              <button type="button" className="cdx-termtabs__tab-main" onClick={() => setActiveKey(tab.key)}>
                <span className={`cdx-termtabs__dot cdx-termtabs__dot--${tab.status === 'exited' ? 'exited' : tab.status === 'failed' ? 'failed' : 'running'}`}
                  title={tab.status === 'exited' ? `Exited${tab.exitCode !== undefined ? ` (code ${tab.exitCode})` : ''}` : tab.status === 'failed' ? 'Failed to start' : 'Running'} />
                <TerminalSquare size={12} className="cdx-termtabs__tab-icon" />
                <span className="cdx-termtabs__tab-title">{tab.title ?? `Terminal ${tab.key}`}</span>
              </button>
              <button type="button" className="cdx-termtabs__close" onClick={() => closeTab(tab.key)} aria-label="Close terminal">
                <X size={11} />
              </button>
            </div>
          )
        })}
        <button type="button" className="cdx-termtabs__add" onClick={addTab} aria-label="New terminal" title="New terminal" disabled={tabs.length >= MAX_TABS}>
          <Plus size={13} />
        </button>
      </div>
      <div className="cdx-termtabs__panes">
        {tabs.map((tab) => (
          <div
            key={tab.key}
            ref={(el) => { if (el) hostsRef.current.set(tab.key, el) }}
            className="cdx-termtabs__pane"
            style={{ display: tab.key === activeKey ? 'block' : 'none' }}
          />
        ))}
      </div>
    </div>
  )
}
