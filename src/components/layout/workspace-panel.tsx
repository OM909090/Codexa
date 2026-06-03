import { motion, AnimatePresence } from 'framer-motion'
import { useSettingsStore } from '@/stores/use-settings-store'
import { EditorPanel } from '@/components/editor/editor-panel'
import { TerminalPanel } from '@/components/terminal/terminal-panel'
import { Sidebar } from '@/components/layout/sidebar'
import { BrowserVisionPanel } from '@/components/ai/browser-vision-panel'

function WorkspaceHeader({ label }: { label: string }) {
  return (
    <div className="h-9 px-3 flex items-center gap-2 border-b border-[#1c1e26]/40 bg-[#08090c] shrink-0 select-none">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-[#6b7280]">
        {label}
      </div>
    </div>
  )
}

function EmptyWorkspace() {
  return (
    <div className="h-full flex flex-col items-center justify-center bg-[#050505] text-[#6b7280]">
      <div className="flex flex-col items-center gap-3">
        <div className="size-12 rounded-xl bg-gradient-to-br from-[#58a6ff]/5 to-[#bc8cff]/5 flex items-center justify-center border border-[#1c1e26]/40">
          <svg viewBox="0 0 24 24" className="size-6 text-[#58a6ff]/30" fill="currentColor">
            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2zM14 2v6h6"/>
          </svg>
        </div>
        <div className="text-center">
          <p className="text-sm font-medium text-[#9ca3af]">No workspace active</p>
          <p className="text-[11px] text-[#4b5563] mt-0.5">Select a view from the left sidebar</p>
        </div>
      </div>
    </div>
  )
}

export function WorkspacePanel() {
  const rightPanelView = useSettingsStore((s) => s.rightPanelView)
  const rightPanelVisible = useSettingsStore((s) => s.rightPanelVisible)

  if (!rightPanelVisible || !rightPanelView) {
    return <EmptyWorkspace />
  }

  const renderContent = () => {
    switch (rightPanelView) {
      case 'editor':
        return (
          <>
            <WorkspaceHeader label="Editor" />
            <EditorPanel />
          </>
        )
      case 'terminal':
        return (
          <>
            <WorkspaceHeader label="Terminal" />
            <TerminalPanel />
          </>
        )
      case 'filetree':
        return (
          <>
            <WorkspaceHeader label="Explorer" />
            <Sidebar />
          </>
        )
      case 'browser':
        return (
          <div className="flex-1 min-h-0 flex flex-col">
            <BrowserVisionPanel />
          </div>
        )
      default:
        return <EmptyWorkspace />
    }
  }

  return (
    <AnimatePresence mode="wait">
      <motion.div
        key={rightPanelView}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.15 }}
        className="h-full flex flex-col bg-[#050505]"
      >
        {renderContent()}
      </motion.div>
    </AnimatePresence>
  )
}
