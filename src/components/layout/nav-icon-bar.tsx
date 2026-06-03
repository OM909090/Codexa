import { useState } from 'react'
import {
  FileCode, Terminal, FolderTree, Globe, Settings,
  Plus, Home, Bot
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useSettingsStore, type RightPanelView } from '@/stores/use-settings-store'
import { useAgentStore } from '@/stores/use-agent-store'
import { useVisionStore } from '@/stores/use-vision-store'
import { useAppStore } from '@/stores/use-app-store'
import { motion, AnimatePresence } from 'framer-motion'

interface NavItem {
  id: RightPanelView
  icon: React.ReactNode
  label: string
  disabled?: boolean
  onClick?: () => void
}

export function NavIconBar() {
  const toggleRightPanelView = useSettingsStore((s) => s.toggleRightPanelView)
  const rightPanelView = useSettingsStore((s) => s.rightPanelView)
  const rightPanelVisible = useSettingsStore((s) => s.rightPanelVisible)
  const clearMessages = useAgentStore((s) => s.clearMessages)
  const agentState = useAgentStore((s) => s.agentState)
  const isVisionActive = useVisionStore((s) => s.isActive)
  const setPhase = useAppStore((s) => s.setPhase)
  const [hovered, setHovered] = useState<string | null>(null)

  const isAgentRunning = agentState !== "idle" && agentState !== "done"
  const isAgentControlling = isAgentRunning && isVisionActive

  const isActive = (id: RightPanelView) => rightPanelVisible && rightPanelView === id

  const handleNewSession = () => {
    clearMessages()
  }

  const handleSettings = () => {
    window.dispatchEvent(new CustomEvent('open-settings'))
  }

  const workspaceItems: NavItem[] = [
    { id: 'editor', icon: <FileCode className="size-[18px]" />, label: 'Editor' },
    { id: 'terminal', icon: <Terminal className="size-[18px]" />, label: 'Terminal' },
    { id: 'filetree', icon: <FolderTree className="size-[18px]" />, label: 'Explorer' },
    { id: 'browser', icon: <Globe className="size-[18px]" />, label: 'Browser' },
  ]

  return (
    <div className="w-[52px] h-full flex flex-col items-center py-3 gap-1 bg-[#08090c] border-r border-[#1c1e26]/40 shrink-0 select-none z-30">
      {/* App Logo */}
      <div className="mb-3">
        <div className="size-8 rounded-lg bg-gradient-to-br from-[#58a6ff] to-[#bc8cff] flex items-center justify-center shadow-lg shadow-[#58a6ff]/10">
          <Bot className="size-4 text-white" />
        </div>
      </div>

      <div className="w-6 h-px bg-[#1c1e26]/60 mb-2" />

      {/* New Session */}
      <button
        onClick={handleNewSession}
        className={cn(
          "size-9 rounded-lg flex items-center justify-center transition-all cursor-pointer mb-1",
          "text-[#6b7280] hover:text-slate-200 hover:bg-[#181a20]"
        )}
        title="New Session"
      >
        <Plus className="size-[18px]" />
      </button>

      <div className="w-6 h-px bg-[#1c1e26]/60 mb-2" />

      {/* Navigation Items */}
      {workspaceItems.map((item) => {
        const isBrowserItem = item.id === 'browser'
        const showAgentPulse = isBrowserItem && isAgentControlling

        return (
          <button
            key={item.id}
            onClick={() => !item.disabled && toggleRightPanelView(item.id)}
            onMouseEnter={() => setHovered(item.id)}
            onMouseLeave={() => setHovered(null)}
            disabled={item.disabled}
            className={cn(
              "relative size-9 rounded-lg flex items-center justify-center transition-all cursor-pointer mb-0.5",
              isActive(item.id)
                ? "text-[#58a6ff] bg-[#58a6ff]/10"
                : item.disabled
                  ? "text-[#3a3f4b] cursor-not-allowed"
                  : "text-[#6b7280] hover:text-slate-200 hover:bg-[#181a20]"
            )}
          >
            <div className="relative">
              {item.icon}
              {/* Agent controlling pulse indicator */}
              {showAgentPulse && (
                <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-blue-400 animate-ping" />
              )}
              {showAgentPulse && (
                <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-blue-400" />
              )}
            </div>

            {/* Active indicator dot */}
            {isActive(item.id) && (
              <motion.div
                layoutId="nav-active-dot"
                className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-4 bg-[#58a6ff] rounded-r-full"
                transition={{ type: 'spring', stiffness: 400, damping: 30 }}
              />
            )}

            {/* Tooltip */}
            <AnimatePresence>
              {hovered === item.id && (
                <motion.div
                  initial={{ opacity: 0, x: -4 }}
                  animate={{ opacity: 1, x: 0 }}
                  exit={{ opacity: 0, x: -4 }}
                  transition={{ duration: 0.1 }}
                  className="absolute left-full ml-2 px-2 py-1 rounded-md bg-[#0d1117] border border-[#232731] shadow-xl whitespace-nowrap z-50"
                >
                  <span className="text-[11px] text-slate-300 font-medium">{item.label}</span>
                  {showAgentPulse && (
                    <span className="text-[10px] text-blue-400 ml-1">(Agent controlling)</span>
                  )}
                  {item.disabled && <span className="text-[10px] text-[#4b5563] ml-1">(Coming soon)</span>}
                  {!item.disabled && !showAgentPulse && (
                    <span className="text-[10px] text-[#4b5563] ml-1">
                      {isActive(item.id) ? 'Click to hide' : 'Click to show'}
                    </span>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </button>
        )
      })}

      <div className="flex-1" />

      {/* Settings */}
      <button
        onClick={handleSettings}
        onMouseEnter={() => setHovered('settings')}
        onMouseLeave={() => setHovered(null)}
        className={cn(
          "relative size-9 rounded-lg flex items-center justify-center transition-all cursor-pointer mb-1",
          "text-[#6b7280] hover:text-slate-200 hover:bg-[#181a20]"
        )}
        title="Settings"
      >
        <Settings className="size-[18px]" />
        <AnimatePresence>
          {hovered === 'settings' && (
            <motion.div
              initial={{ opacity: 0, x: -4 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -4 }}
              transition={{ duration: 0.1 }}
              className="absolute left-full ml-2 px-2 py-1 rounded-md bg-[#0d1117] border border-[#232731] shadow-xl whitespace-nowrap z-50"
            >
              <span className="text-[11px] text-slate-300 font-medium">Settings</span>
            </motion.div>
          )}
        </AnimatePresence>
      </button>

      {/* Home / Welcome */}
      <button
        onClick={() => setPhase('welcome')}
        onMouseEnter={() => setHovered('welcome')}
        onMouseLeave={() => setHovered(null)}
        className={cn(
          "relative size-9 rounded-lg flex items-center justify-center transition-all cursor-pointer mb-1",
          "text-[#6b7280] hover:text-slate-200 hover:bg-[#181a20]"
        )}
        title="Welcome"
      >
        <Home className="size-[18px]" />
        <AnimatePresence>
          {hovered === 'welcome' && (
            <motion.div
              initial={{ opacity: 0, x: -4 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -4 }}
              transition={{ duration: 0.1 }}
              className="absolute left-full ml-2 px-2 py-1 rounded-md bg-[#0d1117] border border-[#232731] shadow-xl whitespace-nowrap z-50"
            >
              <span className="text-[11px] text-slate-300 font-medium">Welcome</span>
            </motion.div>
          )}
        </AnimatePresence>
      </button>
    </div>
  )
}
