import { useEditorStore } from '@/stores/use-editor-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { useTerminalStore } from '@/stores/use-terminal-store'
import { useAgentStore } from '@/stores/use-agent-store'
import { cn } from '@/lib/utils'
import { GitBranch, Bot, FileCode, Folder, Zap } from 'lucide-react'

export function StatusBar() {
  const activeTabId = useEditorStore((s) => s.activeTabId)
  const tabs = useEditorStore((s) => s.tabs)
  const activeTab = tabs.find((t) => t.id === activeTabId)
  const rootPath = useFileTreeStore((s) => s.rootPath)
  const sessions = useTerminalStore((s) => s.sessions)
  const agentState = useAgentStore((s) => s.agentState)

  const projectName = rootPath ? rootPath.split(/[/\\]/).pop() || rootPath : null

  // FIX: path-display-normalize: collapse parent-dir traversal sequences
  // (`..`, `.`) out of any user-supplied path before showing it. An LLM
  // that returns `../../etc/passwd` shouldn't be rendered as a project
  // name verbatim in the status bar.
  const sanitizedPath = activeTab?.path
    ? activeTab.path.replace(/\/+/g, '/').replace(/(^|\/)\.\.(\/|$)/g, '$1…$2')
    : null

  const agentLabel =
    agentState === 'idle'
      ? 'Idle'
      : agentState === 'thinking'
        ? 'Thinking...'
        : agentState === 'generating'
          ? 'Generating...'
          : agentState === 'applying'
            ? 'Applying...'
            : 'Done'

  const agentColor =
    agentState === 'idle'
      ? 'text-muted-foreground'
      : agentState === 'thinking'
        ? 'text-amber-400'
        : agentState === 'generating'
          ? 'text-[#bc8cff]'
          : agentState === 'applying'
            ? 'text-[#58a6ff]'
            : 'text-green-400'

  return (
    <footer className="h-6 border-t border-border bg-[#161b22] flex items-center justify-between px-3 text-[11px] text-muted-foreground z-30 shrink-0 select-none">
      {/* Left section */}
      <div className="flex items-center gap-3">
        {projectName && (
          <div className="flex items-center gap-1.5">
            <Folder className="size-3 text-muted-foreground/60" />
            <span className="text-foreground/70 truncate max-w-[140px]">{projectName}</span>
          </div>
        )}

        {activeTab ? (
          <>
            <div className="w-px h-3 bg-border" />
            <div className="flex items-center gap-1.5">
              <FileCode className="size-3 text-muted-foreground/60" />
              <span className="text-foreground/70 truncate max-w-[200px]">{activeTab.name}</span>
              <span className="text-muted-foreground/40">{sanitizedPath ?? activeTab.path}</span>
            </div>
            <div className="w-px h-3 bg-border" />
            <span className="text-[#58a6ff] tabular-nums">Ln 1, Col 1</span>
            <div className="w-px h-3 bg-border" />
            <span>{activeTab.language.toUpperCase()}</span>
            <div className="w-px h-3 bg-border" />
            <span>UTF-8</span>
          </>
        ) : (
          <>
            <div className="w-px h-3 bg-border" />
            <span className="text-muted-foreground/50">No file open</span>
          </>
        )}
      </div>

      {/* Right section */}
      <div className="flex items-center gap-3">
        {/* Agent Status */}
        <div className={cn('flex items-center gap-1.5', agentColor)}>
          <Bot className="size-3" />
          <span className="tabular-nums">{agentLabel}</span>
        </div>

        <div className="w-px h-3 bg-border" />

        {/* Branch */}
        <div className="flex items-center gap-1.5 text-muted-foreground/70">
          <GitBranch className="size-3" />
          <span>main</span>
        </div>

        <div className="w-px h-3 bg-border" />

        {/* Tab count */}
        <span className="tabular-nums">
          {tabs.length} file{tabs.length !== 1 ? 's' : ''}
        </span>

        {sessions.length > 0 && (
          <>
            <div className="w-px h-3 bg-border" />
            <div className="flex items-center gap-1.5">
              <Zap className="size-3 text-[#58a6ff]" />
              <span>bash</span>
            </div>
          </>
        )}
      </div>
    </footer>
  )
}
