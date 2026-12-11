import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, X, TerminalSquare } from 'lucide-react'
import { Terminal, type IDisposable, type ITheme } from '@xterm/xterm'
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

interface TermInstance {
  term: Terminal
  fit: FitAddon
  ro: ResizeObserver
  dataDisp?: IDisposable
  resizeDisp?: IDisposable
}

const MAX_TABS = 8
const MAX_PENDING = 200
const EXIT_MARKER = /\[process exited: ([0-9-]+)\]/

function readTerminalTheme(): ITheme {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { background: '#0f1117', foreground: '#c9d1d9' }
  }
  const styles = window.getComputedStyle(document.documentElement)
  const pick = (vars: string[], fallback: string): string => {
    for (const v of vars) {
      const val = styles.getPropertyValue(v).trim()
      if (val) return val
    }
    return fallback
  }
  const isLight = document.documentElement.dataset.theme === 'light'
  const background = pick(
    ['--cdx-bg-sunken', '--cdx-bg', '--cdx-surface'],
    isLight ? '#f6f8fa' : '#0f1117'
  )
  const foreground = pick(
    ['--cdx-text', '--cdx-fg'],
    isLight ? '#1f2328' : '#c9d1d9'
  )
  const cursor = pick(['--cdx-accent', '--cdx-text'], isLight ? '#0969da' : '#c9d1d9')
  return { background, foreground, cursor }
}

function disposeTermInstance(inst: TermInstance): void {
  try { inst.ro.disconnect() } catch { /* already disconnected */ }
  try { inst.dataDisp?.dispose() } catch { /* already disposed */ }
  try { inst.resizeDisp?.dispose() } catch { /* already disposed */ }
  try { inst.term.dispose() } catch { /* already disposed */ }
}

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
  const termsRef = useRef(new Map<number, TermInstance>())
  // Synchronous in-flight guard so concurrent `tabs` updates never spawn
  // duplicate backend PTYs or attach duplicate xterm listeners for one tab.
  const spawningRef = useRef(new Set<number>())

  // Create exactly one tab on mount.
  useEffect(() => {
    if (!hasBridge) return
    seqRef.current += 1
    const initialKey = seqRef.current
    setTabs([{ key: initialKey, termId: null, status: 'starting', cwd, pending: [] }])
    setActiveKey(initialKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Cleanup every xterm, ResizeObserver, disposable, and live PTY on unmount.
  useEffect(() => {
    const terms = termsRef.current
    const hosts = hostsRef.current
    const spawning = spawningRef.current
    return () => {
      for (const inst of terms.values()) disposeTermInstance(inst)
      terms.clear()
      hosts.clear()
      spawning.clear()
    }
  }, [])

  // Sync xterm palette whenever the root theme changes (dark <-> light).
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const syncTheme = (): void => {
      const theme = readTerminalTheme()
      for (const inst of termsRef.current.values()) {
        inst.term.options.theme = theme
      }
    }
    const mo = new MutationObserver(syncTheme)
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] })
    return () => mo.disconnect()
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
      const m = EXIT_MARKER.exec(payload.data)
      if (m) {
        const code = Number(m[1])
        setTabs((prev) => prev.map((t) => (t.key === tab.key ? { ...t, status: 'exited', exitCode: Number.isFinite(code) ? code : undefined } : t)))
      }
      term.write(payload.data)
    })
    return () => unsub?.()
  }, [byTermId])

  // Spawn PTYs for tabs that need one.
  useEffect(() => {
    if (!hasBridge) return
    for (const tab of tabs) {
      if (tab.termId !== null || tab.status !== 'starting') continue
      if (spawningRef.current.has(tab.key)) continue
      spawningRef.current.add(tab.key)
      const tabKey = tab.key
      void codexa
        .createTerminal(tab.cwd)
        .then(({ id }) => {
          spawningRef.current.delete(tabKey)
          // If the tab was closed while spawn was in flight, kill the orphan PTY.
          if (!tabsRef.current.some((t) => t.key === tabKey)) {
            void codexa
              .killTerminal(id)
              .catch((err) => swallow(err, 'ui.terminal_kill_orphan_failed', { id }))
            return
          }
          setTabs((prev) =>
            prev.map((t) =>
              t.key === tabKey ? { ...t, termId: id, status: 'running', pending: t.pending.filter((p) => p.id === id) } : t
            )
          )
          const inst = termsRef.current.get(tabKey)
          if (inst) {
            const { term } = inst
            for (const p of tabsRef.current.find((t) => t.key === tabKey)?.pending ?? []) {
              if (p.id === id) term.write(p.data)
            }
            setTabs((prev) => prev.map((t) => (t.key === tabKey ? { ...t, pending: [] } : t)))
            inst.dataDisp?.dispose()
            inst.resizeDisp?.dispose()
            inst.dataDisp = term.onData((data) => {
              void codexa
                .sendTerminalInput(id, data)
                .catch((err) => swallow(err, 'ui.terminal_input_failed', { id }))
            })
            inst.resizeDisp = term.onResize(({ cols, rows }) => {
              void codexa
                .resizeTerminal(id, cols, rows)
                .catch((err) => swallow(err, 'ui.terminal_resize_failed', { id }))
            })
            void codexa
              .resizeTerminal(id, term.cols, term.rows)
              .catch((err) => swallow(err, 'ui.terminal_resize_failed', { id, phase: 'init' }))
          }
        })
        .catch((err) => {
          spawningRef.current.delete(tabKey)
          swallow(err, 'ui.terminal_spawn_failed', { tabKey })
          setTabs((prev) => prev.map((t) => (t.key === tabKey ? { ...t, status: 'failed', pending: [] } : t)))
        })
    }
  }, [tabs])

  // Mount an xterm per tab (create if missing, dispose if tab removed).
  useEffect(() => {
    if (!hasBridge) return
    const liveKeys = new Set(tabs.map((t) => t.key))
    for (const [key, inst] of termsRef.current) {
      if (!liveKeys.has(key)) {
        disposeTermInstance(inst)
        termsRef.current.delete(key)
        hostsRef.current.delete(key)
      }
    }
    for (const tab of tabs) {
      if (termsRef.current.has(tab.key)) continue
      const host = hostsRef.current.get(tab.key)
      if (!host) continue
      const term = new Terminal({
        fontFamily: 'JetBrains Mono, monospace',
        fontSize: 12,
        cursorBlink: true,
        theme: readTerminalTheme(),
        allowProposedApi: true
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      term.open(host)
      try { fit.fit() } catch (err) { swallow(err, 'ui.terminal_fit_failed', { phase: 'mount' }) }
      const ro = new ResizeObserver(() => {
        try { fit.fit() } catch { /* hidden pane */ }
      })
      ro.observe(host)
      const inst: TermInstance = { term, fit, ro }
      if (tab.termId) {
        const id = tab.termId
        inst.dataDisp = term.onData((data) => {
          void codexa
            .sendTerminalInput(id, data)
            .catch((err) => swallow(err, 'ui.terminal_input_failed', { id }))
        })
        inst.resizeDisp = term.onResize(({ cols, rows }) => {
          void codexa
            .resizeTerminal(id, cols, rows)
            .catch((err) => swallow(err, 'ui.terminal_resize_failed', { id }))
        })
      }
      termsRef.current.set(tab.key, inst)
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
  }, [tabs, activeKey])

  const addTab = useCallback(() => {
    if (tabsRef.current.length >= MAX_TABS) return
    seqRef.current += 1
    const key = seqRef.current
    setTabs((prev) => {
      if (prev.length >= MAX_TABS) return prev
      return [...prev, { key, termId: null, status: 'starting', cwd, pending: [] }]
    })
    setActiveKey(key)
  }, [cwd])

  const closeTab = useCallback((key: number) => {
    const current = tabsRef.current
    const tab = current.find((t) => t.key === key)
    if (tab?.termId) {
      void codexa
        .killTerminal(tab.termId)
        .catch((err) => swallow(err, 'ui.terminal_kill_failed', { id: tab.termId }))
    }
    spawningRef.current.delete(key)
    const inst = termsRef.current.get(key)
    if (inst) {
      disposeTermInstance(inst)
      termsRef.current.delete(key)
    }
    hostsRef.current.delete(key)
    const remaining = current.filter((t) => t.key !== key)
    setTabs((prev) => prev.filter((t) => t.key !== key))
    if (key === activeKey) {
      const nextLast = remaining[remaining.length - 1]
      setActiveKey(nextLast ? nextLast.key : 0)
    }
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
            ref={(el) => {
              if (el) hostsRef.current.set(tab.key, el)
              else hostsRef.current.delete(tab.key)
            }}
            className="cdx-termtabs__pane"
            style={{ display: tab.key === activeKey ? 'block' : 'none' }}
          />
        ))}
      </div>
    </div>
  )
}
