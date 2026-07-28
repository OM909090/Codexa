import { useEffect, useRef } from 'react'
import { swallow } from '@shared/swallow'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { codexa, hasBridge } from '../lib/api'
import './TerminalPane.css'

/**
 * A PTY-backed terminal. Creates a backend terminal via `createTerminal`,
 * streams output through `onTerminalData`, and forwards keystrokes back.
 */
export function TerminalPane({ cwd }: { cwd?: string }) {
  const hostRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasBridge || !hostRef.current) return
    let disposed = false
    let termId: string | null = null
    // Output frames that arrive before createTerminal resolves (the shell
    // prompt fires immediately on spawn); replayed once the id is known.
    const pending: Array<{ id: string; data: string }> = []

    const term = new Terminal({
      fontFamily: 'JetBrains Mono, monospace',
      fontSize: 12,
      cursorBlink: true,
      theme: { background: '#0f1117', foreground: '#c9d1d9' },
      allowProposedApi: true
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(hostRef.current)
    try {
      fit.fit()
    } catch (err) {
      swallow(err, 'ui.terminal_fit_failed', { phase: 'mount' })
    }

    // Subscribe BEFORE creating the terminal so no early output is dropped.
    const unsub = codexa.onTerminalData((payload) => {
      if (termId === null) {
        pending.push(payload)
      } else if (payload.id === termId) {
        term.write(payload.data)
      }
    })

    void codexa
      .createTerminal(cwd)
      .then(({ id }) => {
        if (disposed) {
          void codexa.killTerminal(id)
          return
        }
        termId = id
        // Flush any output that arrived before this promise resolved (the shell
        // prompt is emitted immediately on spawn, before we knew the id).
        for (const p of pending) if (p.id === id) term.write(p.data)
        pending.length = 0
        term.onData((data) => {
          void codexa.sendTerminalInput(id, data)
        })
        term.onResize(({ cols, rows }) => {
          void codexa.resizeTerminal(id, cols, rows)
        })
        void codexa.resizeTerminal(id, term.cols, term.rows)
      })
      .catch(() => {
        term.write('\r\n\x1b[31mFailed to start terminal.\x1b[0m\r\n')
      })

    const onResize = () => {
      try {
        fit.fit()
      } catch (err) {
        swallow(err, 'ui.terminal_fit_failed', { phase: 'resize' })
      }
    }
    const ro = new ResizeObserver(onResize)
    ro.observe(hostRef.current)

    return () => {
      disposed = true
      ro.disconnect()
      unsub?.()
      if (termId) void codexa.killTerminal(termId)
      term.dispose()
    }
  }, [cwd])

  return <div className="cdx-term" ref={hostRef} />
}
