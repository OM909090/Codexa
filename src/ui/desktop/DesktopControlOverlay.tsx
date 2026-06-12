import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useUIStore } from '../../store/uiStore'

// ─── Desktop Capture View ───────────────────────────────────────────────────
// Renders the actual desktop screen capture using Electron's desktopCapturer
// via MediaStream and displays it in a <video> element. The agent control
// overlay shows current action/thought and step log on the left side.

const StepIcon: React.FC<{ status: string }> = ({ status }) => {
  if (status === 'running') return <span className="text-[#f9e2af]">◐</span>
  if (status === 'success') return <span className="text-[#a6e3a1]">●</span>
  if (status === 'error') return <span className="text-[#f38ba8]">✕</span>
  return <span className="text-[var(--text-faint)]">○</span>
}

export const DesktopControlOverlay: React.FC = () => {
  const desktopAction = useUIStore((s) => s.desktopAction)
  const desktopThought = useUIStore((s) => s.desktopThought)
  const isDesktopRunning = useUIStore((s) => s.isDesktopRunning)
  const stopDesktop = useUIStore((s) => s.stopDesktop)
  const pauseDesktop = useUIStore((s) => s.pauseDesktop)
  const desktopSourceId = useUIStore((s) => s.desktopSourceId)
  const setDesktopSourceId = useUIStore((s) => s.setDesktopSourceId)

  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const [isPaused, setIsPaused] = useState(false)
  const [sources, setSources] = useState<{ id: string; name: string }[]>([])
  const [captureError, setCaptureError] = useState<string | null>(null)
  const [isCapturing, setIsCapturing] = useState(false)

  const [position, setPosition] = useState({ x: 0, y: 0 })
  const [isMinimized, setIsMinimized] = useState(false)
  const dragRef = useRef<{ isDragging: boolean; startX: number; startY: number; posX: number; posY: number }>({
    isDragging: false,
    startX: 0,
    startY: 0,
    posX: 0,
    posY: 0,
  })

  // ─── Dragging handler ─────────────────────────────────────────────────────
  const handleDragStart = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, select, option')) return
    e.preventDefault()
    dragRef.current.isDragging = true
    dragRef.current.startX = e.clientX
    dragRef.current.startY = e.clientY
    dragRef.current.posX = position.x
    dragRef.current.posY = position.y

    const onMouseMove = (ev: MouseEvent) => {
      if (!dragRef.current.isDragging) return
      const dx = ev.clientX - dragRef.current.startX
      const dy = ev.clientY - dragRef.current.startY
      setPosition({
        x: dragRef.current.posX + dx,
        y: dragRef.current.posY + dy,
      })
    }

    const onMouseUp = () => {
      dragRef.current.isDragging = false
      document.removeEventListener('mousemove', onMouseMove)
      document.removeEventListener('mouseup', onMouseUp)
    }

    document.addEventListener('mousemove', onMouseMove)
    document.addEventListener('mouseup', onMouseUp)
  }

  // ─── Load available sources ──────────────────────────────────────────────
  useEffect(() => {
    const loadSources = async () => {
      try {
        const res = await window.agentAPI.invoke('desktop:get-sources')
        if (res.success && Array.isArray(res.data)) {
          setSources(res.data)
          if (res.data.length > 0 && !desktopSourceId) {
            setDesktopSourceId(res.data[0].id)
          }
        }
      } catch (err: any) {
        setCaptureError(err.message ?? 'Failed to get sources')
      }
    }
    loadSources()
  }, [desktopSourceId, setDesktopSourceId])

  // ─── Start capture when source selected ──────────────────────────────────
  const startCapture = useCallback(async () => {
    if (!desktopSourceId) return
    setCaptureError(null)
    setIsCapturing(true)

    try {
      // Stop existing stream
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
      }

      const stream = await (navigator.mediaDevices as any).getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: desktopSourceId,
            maxWidth: 1920,
            maxHeight: 1080,
            maxFrameRate: 30,
          },
        },
      })

      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        videoRef.current.play().catch(() => {})
      }
    } catch (err: any) {
      setCaptureError(err.message ?? 'Failed to capture desktop')
      setIsCapturing(false)
    }
  }, [desktopSourceId])

  useEffect(() => {
    if (desktopSourceId) {
      startCapture()
    }
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop())
        streamRef.current = null
      }
    }
  }, [desktopSourceId, startCapture])

  // ─── Keyboard shortcuts ──────────────────────────────────────────────────
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopDesktop()
      } else if (e.key === ' ' && e.shiftKey) {
        setIsPaused((p) => {
          pauseDesktop()
          return !p
        })
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [stopDesktop, pauseDesktop])

  return (
    <div className="relative w-full h-full bg-[var(--bg-crust)] overflow-hidden flex items-center justify-center">
      {/* ─── Live Desktop Capture (Full Screen) ─────────────────────────── */}
      {captureError ? (
        <div className="flex flex-col items-center gap-3 text-center px-4 z-10 animate-fade-in">
          <span className="text-3xl">⚠️</span>
          <div className="text-[13px] text-[var(--accent-red)] font-semibold">Desktop capture error</div>
          <div className="text-[11px] text-[var(--text-muted)] max-w-sm font-mono">{captureError}</div>
          <button
            onClick={startCapture}
            className="text-[11px] px-3 py-1.5 rounded-lg border border-[var(--border-default)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-all active:scale-95"
          >
            Retry
          </button>
        </div>
      ) : (
        <video
          ref={videoRef}
          className="w-full h-full object-contain"
          autoPlay
          muted
          playsInline
          style={{
            filter: isPaused ? 'brightness(0.4) blur(2px)' : 'none',
            transition: 'filter 0.3s ease',
          }}
        />
      )}
      {isPaused && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-10 animate-scale-in">
          <span className="text-4xl text-white/50 bg-black/30 w-16 h-16 rounded-full flex items-center justify-center backdrop-blur-sm shadow-xl">⏸</span>
        </div>
      )}

      {/* ─── Floating UI-AGENT Overlay (Drag & Drop, Minimizable) ───────── */}
      <div 
        onMouseDown={handleDragStart}
        className={`absolute bottom-6 right-6 w-[320px] rounded-xl p-3 glass-card shadow-2xl flex flex-col gap-2 z-20 transition-all duration-300 animate-scale-in cursor-grab active:cursor-grabbing select-none ${
          isDesktopRunning ? 'agent-active-glow' : ''
        }`}
        style={{
          transform: `translate(${position.x}px, ${position.y}px)`,
        }}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-default)] pb-1.5">
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-bold text-[var(--accent-blue)]">⬡ UI-AGENT</span>
            {isDesktopRunning && (
              <span className="flex items-center gap-1 text-[9px] text-[var(--accent-green)]">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent-green)] animate-pulse" />
                running
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <select
              value={desktopSourceId ?? ''}
              onChange={(e) => setDesktopSourceId(e.target.value || null)}
              className="bg-[var(--bg-input)] border border-[var(--border-default)] text-[9px] text-[var(--text-primary)] px-1.5 py-0.5 rounded outline-none max-w-[100px] cursor-pointer"
            >
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <button
              onClick={() => setIsMinimized(!isMinimized)}
              className="text-[var(--text-muted)] hover:text-[var(--text-primary)] text-[10px] w-5 h-5 rounded hover:bg-[var(--bg-hover)] flex items-center justify-center transition-colors"
              title={isMinimized ? 'Expand' : 'Minimize'}
            >
              {isMinimized ? '＋' : '－'}
            </button>
            <button
              className="text-[var(--text-muted)] hover:text-[var(--accent-red)] text-[11px] w-5 h-5 rounded hover:bg-[var(--bg-hover)] flex items-center justify-center transition-colors"
              onClick={stopDesktop}
              title="Close (Esc)"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Content body */}
        <div className={`transition-all duration-300 overflow-hidden ${isMinimized ? 'max-h-0 opacity-0 pointer-events-none' : 'max-h-[220px] opacity-100'}`}>
          <div className="space-y-2.5 max-h-[160px] overflow-y-auto pr-1 py-1 scroll-hover">
            {desktopAction && (
              <div key={desktopAction} className="animate-fade-in">
                <div className="text-[9px] text-[var(--text-muted)] uppercase tracking-wider mb-0.5 font-bold">
                  ⚡ Action
                </div>
                <div className="bg-[var(--bg-active)] rounded-lg px-2.5 py-1.5 text-[10px] font-mono text-[var(--accent-blue)] break-all border border-[var(--border-default)] shadow-inner">
                  {desktopAction}
                </div>
              </div>
            )}

            {desktopThought && (
              <div key={desktopThought} className="animate-fade-in">
                <div className="text-[9px] text-[var(--text-muted)] uppercase tracking-wider mb-0.5 font-bold">
                  💭 Thought
                </div>
                <div className="text-[10px] text-[var(--text-primary)] leading-normal break-words italic pl-1 border-l border-[var(--border-strong)]">
                  {desktopThought}
                </div>
              </div>
            )}

            {!desktopAction && !desktopThought && (
              <div className="text-[10px] text-[var(--text-faint)] text-center py-3">
                Waiting for agent input…
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 pt-2 border-t border-[var(--border-default)] mt-2">
            <button
              className="flex-1 py-1 rounded-lg text-[9px] font-medium border border-[var(--accent-yellow)]/20 text-[var(--accent-yellow)] bg-[var(--accent-yellow-soft)] hover:bg-[var(--accent-yellow-soft)]/20 transition-all transform active:scale-95"
              onClick={() => {
                setIsPaused((p) => {
                  pauseDesktop()
                  return !p
                })
              }}
            >
              {isPaused ? '▶ Resume' : '⏸ Pause'}
            </button>
            <button
              className="flex-1 py-1 rounded-lg text-[9px] font-medium border border-[var(--accent-red)]/20 text-[var(--accent-red)] bg-[var(--accent-red-soft)] hover:bg-[var(--accent-red-soft)]/20 transition-all transform active:scale-95"
              onClick={stopDesktop}
            >
              ⏹ Stop
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
