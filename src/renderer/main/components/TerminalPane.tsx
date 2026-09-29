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
    // Ceiling on that buffer — see the comment in the data handler below.
    const MAX_PENDING_FRAMES = 200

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

    // True once we know whether a terminal exists — either we got its id, or
    // creation failed. Until then output is buffered; after, it is either matched
    // or discarded, never buffered.
    let settled = false

    // Subscribe BEFORE creating the terminal so no early output is dropped.
    const unsub = codexa.onTerminalData((payload) => {
      if (settled) {
        if (payload.id === termId) term.write(payload.data)
        return
      }
      // BOUNDED, and only while genuinely waiting for the id. `onTerminalData` is
      // a broadcast carrying frames from EVERY pty (up to 24), so when
      // createTerminal failed `termId` stayed null forever and this buffer grew
      // with every frame from every other terminal in the app — unbounded, and
      // never read. The cap covers the normal case too: only the shell's first
      // prompt can legitimately arrive in this window.
      if (pending.length < MAX_PENDING_FRAMES) pending.push(payload)
    })

    void codexa
      .createTerminal(cwd)
      .then(({ id }) => {
        if (disposed) {
          void codexa.killTerminal(id)
          return
        }
        termId = id
        settled = true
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
        // Stop buffering and release what was captured. There will never be a
        // `termId`, so anything held here can only be another terminal's output.
        settled = true
        pending.length = 0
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
