import { useState, useEffect } from 'react'
import {
  PanelLeftClose, PanelLeftOpen, MessageSquare, Terminal,
  FolderOpen, Search, Settings
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ToggleTheme } from '@/components/ui/toggle-theme'
import { SettingsModal } from '@/components/ui/settings-modal'
import { useThemeStore } from '@/stores/use-theme-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { handleOpenFolder } from '@/hooks/use-keyboard'
import { cn } from '@/lib/utils'

interface HeaderProps {
  showFileTree: boolean; onToggleFileTree: () => void
  showAgentPanel: boolean; onToggleAgentPanel: () => void
  showTerminal: boolean; onToggleTerminal: () => void
}

function Tooltip({ children, label, shortcut }: { children: React.ReactNode; label: string; shortcut?: string }) {
  return (
    <div className="group relative">
      {children}
      <div className="absolute left-1/2 -translate-x-1/2 top-full mt-1.5 hidden group-hover:flex flex-col items-center z-50 pointer-events-none">
        <div className="bg-[#0d1117] border border-border rounded-md px-2 py-1 shadow-xl whitespace-nowrap">
          <span className="text-[11px] text-foreground">{label}</span>
          {shortcut && <span className="text-[10px] text-muted-foreground ml-1.5">{shortcut}</span>}
        </div>
      </div>
    </div>
  )
}

export function Header({ showFileTree, onToggleFileTree, showAgentPanel, onToggleAgentPanel, showTerminal, onToggleTerminal }: HeaderProps) {
  const theme = useThemeStore((s) => s.theme)
  const setTheme = useThemeStore((s) => s.setTheme)
  const rootPath = useFileTreeStore((s) => s.rootPath)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const projectName = rootPath ? rootPath.split(/[/\\]/).pop() || rootPath : null

  useEffect(() => {
    const handler = () => setSettingsOpen(true)
    window.addEventListener('open-settings', handler)
    return () => window.removeEventListener('open-settings', handler)
  }, [])

  return (
    <>
      <header className="h-9 border-b border-[#1a1c23]/30 bg-[#0a0a0c] flex items-center justify-between px-2.5 z-30 shrink-0 select-none">
        <div className="flex items-center gap-1">
          <Tooltip label="Toggle Sidebar" shortcut="Ctrl+B">
            <Button variant="ghost" size="icon" className="h-6 w-6 hover:bg-[#181a20]" onClick={onToggleFileTree}>
              {showFileTree ? <PanelLeftClose className="size-3.5" /> : <PanelLeftOpen className="size-3.5" />}
            </Button>
          </Tooltip>
          <div className="flex items-center gap-1.5 ml-1">
            <div className="size-4 rounded bg-gradient-to-br from-[#58a6ff] to-[#bc8cff] flex items-center justify-center">
              <span className="text-[8px] font-bold text-white">A</span>
            </div>
            <span className="text-[11px] font-medium text-slate-300">Antigravity</span>
            {projectName && (
              <>
                <span className="text-[11px] text-slate-600 mx-1">/</span>
                <span className="text-[11px] font-semibold text-[#58a6ff] truncate max-w-[160px]">{projectName}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1">
          <Tooltip label="Open Folder" shortcut="Ctrl+O">
            <Button variant="ghost" size="icon" className="h-6 w-6 hover:bg-[#181a20]" onClick={() => handleOpenFolder()}>
              <FolderOpen className="size-3.5" />
            </Button>
          </Tooltip>

          <ToggleTheme theme={theme} onThemeChange={setTheme} />

          <Tooltip label="Search" shortcut="Ctrl+P">
            <Button variant="ghost" size="icon" className="h-6 w-6 hover:bg-[#181a20]">
              <Search className="size-3.5" />
            </Button>
          </Tooltip>

          <div className="w-px h-4 bg-[#1a1c23]/30 mx-1" />

          <Tooltip label="Agent Panel" shortcut="Ctrl+J">
            <Button variant="ghost" size="icon" className={cn('h-6 w-6 hover:bg-[#181a20]', showAgentPanel && 'text-[#bc8cff]')} onClick={onToggleAgentPanel}>
              <MessageSquare className="size-3.5" />
            </Button>
          </Tooltip>

          <Tooltip label="Terminal" shortcut="Ctrl+`">
            <Button variant="ghost" size="icon" className={cn('h-6 w-6 hover:bg-[#181a20]', showTerminal && 'text-[#58a6ff]')} onClick={onToggleTerminal}>
              <Terminal className="size-3.5" />
            </Button>
          </Tooltip>

          <div className="w-px h-4 bg-[#1a1c23]/30 mx-1" />

          <Tooltip label="Settings" shortcut="Ctrl+,">
            <Button variant="ghost" size="icon" className="h-6 w-6 hover:bg-[#181a20]" onClick={() => setSettingsOpen(true)}>
              <Settings className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </header>


      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </>
  )
}
