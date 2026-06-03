import { useState, useCallback, useRef, useEffect } from 'react'
import { motion } from 'framer-motion'
import { NavIconBar } from './nav-icon-bar'
import { AgentPanel } from '@/components/ai/agent-panel'
import { WorkspacePanel } from './workspace-panel'
import { SearchPanel } from '@/components/search/search-panel'
import { CommandPalette } from '@/components/ui/command-palette'
import { useKeyboardShortcuts } from '@/hooks/use-keyboard'
import { useSettingsStore } from '@/stores/use-settings-store'
import { useVisionStore } from '@/stores/use-vision-store'
import { cn } from '@/lib/utils'

export function AppShell() {
  useKeyboardShortcuts()

  const rightPanelVisible = useSettingsStore((s) => s.rightPanelVisible)
  const rightPanelView = useSettingsStore((s) => s.rightPanelView)
  const [leftWidth, setLeftWidth] = useState(520)
  const [resizing, setResizing] = useState(false)

  useEffect(() => {
    if (rightPanelView !== 'browser') {
      useVisionStore.getState().setActive(false)
      useVisionStore.getState().setCurrentAction(null)
    }
  }, [rightPanelView])

  const cleanupRef = useRef<(() => void) | null>(null)
  const leftWidthRef = useRef(leftWidth)
  // FIX: react-hooks/refs — keep the latest width in a ref via an effect
  // rather than writing to it during render. Reading/writing a ref's
  // `.current` during render can desync the value React uses for
  // reconciliation.
  useEffect(() => {
    leftWidthRef.current = leftWidth
  }, [leftWidth])

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    // FIX: resize-listener-leak: tear down any previous unfinished resize
    // before attaching new handlers. Without this, two quick mousedowns could
    // double-attach mousemove/mouseup listeners and leak until unmount.
    cleanupRef.current?.()
    const startX = e.clientX
    const startW = leftWidthRef.current
    setResizing(true)

    // FIX: resize-user-select: prevent text selection while dragging the
    // splitter (otherwise dragging across the page highlights text).
    const prevUserSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'

    const onMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX
      const newW = Math.max(360, Math.min(900, startW + delta))
      setLeftWidth(newW)
    }
    const cleanup = () => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.userSelect = prevUserSelect
      setResizing(false)
      if (cleanupRef.current === cleanup) cleanupRef.current = null
    }
    const onUp = () => cleanup()
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
    cleanupRef.current = cleanup
  }, [])

  // Cleanup resize listeners on unmount
  useEffect(() => {
    return () => { cleanupRef.current?.() }
  }, [])

  return (
    <motion.div
      key="editor"
      className={cn(
        "h-screen w-screen flex overflow-hidden select-none",
        "bg-[#000000]"
      )}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.3 }}
    >
      {/* Far Left: Navigation Icon Bar */}
      <NavIconBar />

      {/* Transparent overlay during resize to prevent child elements from capturing mouse events */}
      {resizing && (
        <div className="fixed inset-0 z-[200] cursor-col-resize" />
      )}

      {/* Left Pane: Agent Chat Panel */}
      <div
        className={cn(
          "flex flex-col min-w-0 overflow-y-auto bg-[#050505]",
          !rightPanelVisible && "flex-1"
        )}
        style={rightPanelVisible ? { width: leftWidth, flexShrink: 0 } : undefined}
      >
        <AgentPanel />
      </div>

      {/* Resize Handle */}
      {rightPanelVisible && (
        <div
          className={cn(
            'w-[3px] cursor-col-resize hover:bg-[#58a6ff] transition-colors z-20 shrink-0',
            resizing && 'bg-[#58a6ff]'
          )}
          onMouseDown={handleResizeStart}
        />
      )}

      {/* Right Pane: Workspace (Editor / Terminal / Browser / FileTree) */}
      {rightPanelVisible && (
        <div className="flex-1 min-w-0 overflow-hidden bg-[#050505] relative">
          <WorkspacePanel />
        </div>
      )}

      {/* Floating Overlays */}
      <SearchPanel />
      <CommandPalette />
    </motion.div>
  )
}
