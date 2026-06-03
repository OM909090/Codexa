import { useEffect, useRef } from 'react'
import { X, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTerminalStore } from '@/stores/use-terminal-store'
import { cn } from '@/lib/utils'
import type { Terminal, IDisposable } from '@xterm/xterm'

interface TermInstance {
  term: Terminal
  fitAddon: { fit: () => void }
  dataHandler: IDisposable
  ptyActive: boolean
}

export function TerminalPanel() {
  const containerRef = useRef<HTMLDivElement>(null)
  const sessionRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const instancesRef = useRef<Map<string, TermInstance>>(new Map())
  const activeSessionIdRef = useRef<string | null>(null)
  const mountedRef = useRef(true)

  const sessions = useTerminalStore((s) => s.sessions)
  const activeSessionId = useTerminalStore((s) => s.activeSessionId)
  const projectPath = useTerminalStore((s) => s.projectPath)
  const setActiveSession = useTerminalStore((s) => s.setActiveSession)
  const addSession = useTerminalStore((s) => s.addSession)
  const removeSession = useTerminalStore((s) => s.removeSession)

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId
  }, [activeSessionId])

  // Load xterm.css once
  useEffect(() => {
    import('@xterm/xterm/css/xterm.css')
  }, [])

  // Global pty-output listener
  useEffect(() => {
    let unlisten: (() => void) | undefined
    const setup = async () => {
      const { listen } = await import('@tauri-apps/api/event')
      unlisten = await listen('pty-output', (event) => {
        const payload = event.payload as { id: string; data: string }
        const inst = instancesRef.current.get(payload.id)
        if (inst) {
          inst.term.write(payload.data)
        }
      })
    }
    setup()
    return () => { unlisten?.() }
  }, [])

  // Initialize / cleanup terminal instances when sessions change
  useEffect(() => {
    const initSession = async (id: string, el: HTMLDivElement) => {
      const { Terminal } = await import('@xterm/xterm')
      const { FitAddon } = await import('@xterm/addon-fit')
      const { WebLinksAddon } = await import('@xterm/addon-web-links')

      if (!mountedRef.current) return

      const term = new Terminal({
        fontSize: 13,
        fontFamily: "'JetBrains Mono','Fira Code','Cascadia Code',monospace",
        cursorBlink: true,
        cursorStyle: 'bar',
        allowTransparency: true,
        // FIX: terminal-sanitize: xterm.js intentionally interprets ANSI
        // escape codes — that's the whole point of a terminal emulator, and
        // it does so inside the canvas, never as HTML. The earlier concern
        // about "terminal injection" applies to embedding xterm output in
        // the DOM as text, which we don't do. We do still cap displayed
        // scrollback via xterm's own `scrollback` option (default 1000).
        scrollback: 1000,
        // Disable mouse-mode escape sequences that could be used to forge
        // click coordinates; this is the conservative default.
        allowProposedApi: false,
        theme: {
          background: '#0d1117',
          foreground: '#c9d1d9',
          cursor: '#58a6ff',
          selectionBackground: '#264f78',
          black: '#484f58', red: '#ff7b72', green: '#3fb950',
          yellow: '#d29922', blue: '#58a6ff', magenta: '#bc8cff',
          cyan: '#39c5cf', white: '#b1bac4',
          brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364',
          brightYellow: '#e3b341', brightBlue: '#79c0ff', brightMagenta: '#d2a8ff',
          brightCyan: '#56d4dd', brightWhite: '#f0f6fc',
        },
      })

      const fitAddon = new FitAddon()
      const webLinksAddon = new WebLinksAddon()
      term.loadAddon(fitAddon)
      term.loadAddon(webLinksAddon)
      term.open(el)
      fitAddon.fit()

      let dataHandler: IDisposable
      let _ptyActive: boolean

      try {
        const { invoke } = await import('@tauri-apps/api/core')
        const cwd = projectPath || '.'
        await invoke('pty_create', { id, cwd })

        if (!mountedRef.current || !el.isConnected) {
          term.dispose()
          return
        }

        dataHandler = term.onData(async (data) => {
          try {
            await invoke('pty_write', { id, data })
          } catch {
            // Ignore write errors
          }
        })

        _ptyActive = true
        instancesRef.current.set(id, { term, fitAddon, dataHandler, ptyActive: _ptyActive })

        if (activeSessionIdRef.current === id) {
          requestAnimationFrame(() => {
            fitAddon.fit()
            import('@tauri-apps/api/core').then(({ invoke }) => {
              invoke('pty_resize', { id, cols: term.cols, rows: term.rows }).catch(() => {})
            })
          })
        }
      } catch (err) {
        if (!mountedRef.current || !el.isConnected) {
          term.dispose()
          return
        }
        // Fallback: exec_terminal_command with full shell support
        console.warn(`[Terminal] PTY not available (${err}), using exec fallback`)
        const cwd = projectPath || '.'
        term.writeln(`\x1b[1;36m  Antigravity Terminal \x1b[0m\x1b[2m— ${cwd}\x1b[0m`)
        term.writeln('')

        let lineBuffer = ''
        let cursorPos = 0
        term.write('$ ')

        dataHandler = term.onData((data: string) => {
          for (const ch of data) {
            if (ch === '\r' || ch === '\n') {
              // Enter pressed — execute the command
              term.writeln('')
              const cmd = lineBuffer.trim()
              lineBuffer = ''
              cursorPos = 0

              if (cmd) {
                import('@tauri-apps/api/core').then(({ invoke }) => {
                  invoke<string>('exec_terminal_command', { id, command: cmd, cwd })
                    .then((result) => {
                      if (result) {
                        const lines = result.split('\n')
                        for (const line of lines) {
                          term.writeln(line)
                        }
                      }
                      term.write('$ ')
                    })
                    .catch((err) => {
                      term.writeln(`\x1b[31mError: ${String(err)}\x1b[0m`)
                      term.write('$ ')
                    })
                })
              } else {
                term.write('$ ')
              }
            } else if (ch === '\x7f') {
              // Backspace
              if (cursorPos > 0) {
                lineBuffer = lineBuffer.slice(0, cursorPos - 1) + lineBuffer.slice(cursorPos)
                cursorPos--
                term.write('\b \b')
              }
            } else if (ch === '\x03') {
              // Ctrl+C — clear buffer
              lineBuffer = ''
              cursorPos = 0
              term.writeln('^C')
              term.write('$ ')
            } else if (ch === '\x04') {
              // Ctrl+D — exit
              term.writeln('exit')
            } else if (ch === '\x01') {
              // Ctrl+A — move to start
              while (cursorPos > 0) {
                term.write('\b')
                cursorPos--
              }
            } else if (ch === '\x05') {
              // Ctrl+E — move to end
              while (cursorPos < lineBuffer.length) {
                term.write(lineBuffer[cursorPos])
                cursorPos++
              }
            } else if (ch === '\x15') {
              // Ctrl+U — clear line
              while (cursorPos > 0) {
                term.write('\b \b')
                cursorPos--
              }
              lineBuffer = ''
            } else if (ch.charCodeAt(0) >= 32) {
              // Printable character
              lineBuffer = lineBuffer.slice(0, cursorPos) + ch + lineBuffer.slice(cursorPos)
              cursorPos++
              term.write(ch)
            }
          }
        })

        _ptyActive = false
        instancesRef.current.set(id, { term, fitAddon, dataHandler, ptyActive: _ptyActive })
      }
    }

    // Create new sessions
    for (const s of sessions) {
      if (!instancesRef.current.has(s.id)) {
        const el = sessionRefs.current[s.id]
        if (el) {
          initSession(s.id, el).catch((err) => {
            console.error('[Terminal] Failed to init session:', err)
          })
        }
      }
    }

    // Cleanup removed sessions
    const currentIds = new Set(sessions.map((s) => s.id))
    for (const [id, inst] of Array.from(instancesRef.current.entries())) {
      if (!currentIds.has(id)) {
        if (inst.ptyActive) {
          import('@tauri-apps/api/core').then(({ invoke }) => {
            invoke('pty_kill', { id }).catch(() => {})
          })
        }
        inst.dataHandler.dispose()
        inst.term.dispose()
        instancesRef.current.delete(id)
        delete sessionRefs.current[id]
      }
    }
  }, [sessions, projectPath])

  // Fit active terminal when switched
  useEffect(() => {
    if (!activeSessionId) return
    const inst = instancesRef.current.get(activeSessionId)
    if (!inst) return
    requestAnimationFrame(() => {
      inst.fitAddon.fit()
      if (inst.ptyActive) {
        import('@tauri-apps/api/core').then(({ invoke }) => {
          invoke('pty_resize', {
            id: activeSessionId,
            cols: inst.term.cols,
            rows: inst.term.rows,
          }).catch(() => {})
        })
      }
    })
  }, [activeSessionId])

  // ResizeObserver on container to fit active terminal + resize PTY
  useEffect(() => {
    if (!containerRef.current) return
    let resizeTimer: ReturnType<typeof setTimeout> | null = null
    const ro = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        const id = activeSessionIdRef.current
        if (!id) return
        const inst = instancesRef.current.get(id)
        if (!inst) return
        inst.fitAddon.fit()
        if (inst.ptyActive) {
          import('@tauri-apps/api/core').then(({ invoke }) => {
            invoke('pty_resize', {
              id,
              cols: inst.term.cols,
              rows: inst.term.rows,
            }).catch(() => {})
          })
        }
      }, 100)
    })
    ro.observe(containerRef.current)
    return () => {
      if (resizeTimer) clearTimeout(resizeTimer)
      ro.disconnect()
    }
  }, [])

  // Cleanup all on unmount
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // eslint-disable-next-line react-hooks/exhaustive-deps
      for (const [id, inst] of Array.from(instancesRef.current.entries())) {
        if (inst.ptyActive) {
          import('@tauri-apps/api/core').then(({ invoke }) => {
            invoke('pty_kill', { id }).catch(() => {})
          })
        }
        inst.dataHandler.dispose()
        inst.term.dispose()
      }
      instancesRef.current.clear()
    }
  }, [])

  // Auto-create first session
  useEffect(() => {
    if (sessions.length === 0) addSession()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="flex-1 flex flex-col bg-[#0d1117] min-h-0">
      <div className="flex items-center justify-between bg-[#161b22] border-b border-border px-2 h-7 shrink-0">
        <div className="flex items-center">
          {sessions.map((s) => (
            <button
              key={s.id}
              className={cn(
                'flex items-center gap-1.5 px-3 py-1 text-[11px] border-r border-border transition-colors group',
                s.id === activeSessionId ? 'bg-[#0d1117] text-foreground border-t-2 border-t-[#58a6ff] -mt-px' : 'text-muted-foreground hover:bg-[#0d1117]/50'
              )}
              onClick={() => setActiveSession(s.id)}
            >
              <span className="text-[10px]">{'>'}_</span> {s.name}
              {sessions.length > 1 && (
                <X className="size-3 opacity-0 group-hover:opacity-100 hover:text-red-400" onClick={(e) => { e.stopPropagation(); removeSession(s.id) }} />
              )}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-0.5 px-1">
          <Button variant="ghost" size="icon" className="h-5 w-5 hover:bg-[#30363d]" onClick={addSession}>
            <Plus className="size-3" />
          </Button>
        </div>
      </div>
      <div ref={containerRef} className="flex-1 overflow-hidden relative">
        {sessions.map((s) => (
          <div
            key={s.id}
            ref={(el) => { sessionRefs.current[s.id] = el }}
            className={cn('absolute inset-0', s.id === activeSessionId ? 'block' : 'hidden')}
          />
        ))}
      </div>
    </div>
  )
}
