import { useState, useCallback } from 'react'
import {
  Plus, Clock, CalendarDays, ChevronDown, ChevronRight,
  Folder, Settings, LayoutGrid, FolderClosed
} from 'lucide-react'
import { useConversationStore } from '@/stores/use-conversation-store'
import { cn } from '@/lib/utils'

export function ProjectsSidebar() {
  const activeConversationId = useConversationStore((s) => s.activeConversationId)
  const activeProject = useConversationStore((s) => s.activeProject)
  const setActiveConversation = useConversationStore((s) => s.setActiveConversation)
  const conversations = useConversationStore((s) => s.conversations)
  const addConversation = useConversationStore((s) => s.addConversation)

  // Track which projects are expanded
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({
    '.openclaw': false,
    'antigravity': true,
    'Desktop': false,
    'frontend': false,
    'hackathon-platform': true,
  })

  const toggleProject = useCallback((project: string) => {
    setExpandedProjects((prev) => ({
      ...prev,
      [project]: !prev[project],
    }))
  }, [])

  const handleNewConversation = useCallback(() => {
    const title = prompt('Enter conversation topic:', 'New Conversation')
    if (title) {
      const id = addConversation(activeProject, title)
      setActiveConversation(id, activeProject)
    }
  }, [activeProject, addConversation, setActiveConversation])

  const menuItems = ['Antigravity', 'File', 'View', 'Window']

  return (
    <div className="h-full flex flex-col bg-[#0b0c0e] border-r border-[#1a1c23]/30 select-none text-slate-300">
      {/* 1. App Top Menu Bar (Matches Image 1 layout) */}
      <div className="h-9 px-4 flex items-center gap-4 bg-[#0a0a0c] border-b border-[#1a1c23]/20">
        {menuItems.map((item) => (
          <span
            key={item}
            className="text-[11px] font-medium text-slate-500 hover:text-slate-200 transition-colors cursor-pointer"
          >
            {item}
          </span>
        ))}
      </div>

      {/* 2. Main Sidebar Content */}
      <div className="flex-1 overflow-y-auto px-2 py-3.5 space-y-4">
        {/* + New Conversation Button */}
        <button
          onClick={handleNewConversation}
          className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-lg bg-[#181a20] border border-[#2b303c]/40 hover:bg-[#20242d] hover:text-white transition-all text-xs font-semibold text-slate-300 shadow-sm shadow-black/20"
        >
          <Plus className="size-3.5 text-slate-400" />
          New Conversation
        </button>

        {/* Conversation History & Scheduled Tasks */}
        <div className="space-y-0.5">
          <button
            onClick={() => alert('Opening Conversation History...')}
            className="w-full flex items-center gap-2.5 py-1.5 px-3 rounded-md hover:bg-[#16181f]/60 hover:text-white transition-colors text-[12px] font-medium text-slate-400"
          >
            <Clock className="size-3.5 text-slate-500" />
            Conversation History
          </button>
          <button
            onClick={() => alert('Opening Scheduled Tasks...')}
            className="w-full flex items-center gap-2.5 py-1.5 px-3 rounded-md hover:bg-[#16181f]/60 hover:text-white transition-colors text-[12px] font-medium text-slate-400"
          >
            <CalendarDays className="size-3.5 text-slate-500" />
            Scheduled Tasks
          </button>
        </div>

        {/* Projects Heading & Items */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between px-3 text-[10px] font-semibold text-slate-500 uppercase tracking-wider">
            <span>Projects</span>
            <div className="flex items-center gap-1.5 text-slate-600">
              <LayoutGrid className="size-3 cursor-pointer hover:text-slate-400" />
            </div>
          </div>

          <div className="space-y-1">
            {Object.keys(conversations).map((project) => {
              const isExpanded = expandedProjects[project]
              const projectConvs = conversations[project] || []

              return (
                <div key={project} className="space-y-0.5">
                  {/* Project Folder Row */}
                  <div
                    onClick={() => toggleProject(project)}
                    className={cn(
                      "flex items-center gap-2 py-1 px-2.5 rounded-md hover:bg-[#16181f]/50 hover:text-white cursor-pointer transition-colors text-[12px] font-medium",
                      activeProject === project ? "text-slate-200" : "text-slate-400"
                    )}
                  >
                    {isExpanded ? (
                      <ChevronDown className="size-3.5 text-slate-600 shrink-0" />
                    ) : (
                      <ChevronRight className="size-3.5 text-slate-600 shrink-0" />
                    )}
                    <Folder className="size-3.5 text-[#58a6ff]/80 shrink-0" />
                    <span className="truncate">{project}</span>
                  </div>

                  {/* Project Conversations Sub-list */}
                  {isExpanded && (
                    <div className="pl-6 space-y-0.5 border-l border-[#1c1e26]/50 ml-4 mb-1">
                      {projectConvs.map((conv) => {
                        const isActive = conv.id === activeConversationId
                        return (
                          <div
                            key={conv.id}
                            onClick={() => setActiveConversation(conv.id, project)}
                            className={cn(
                              "flex items-center justify-between py-1 px-2.5 rounded-md cursor-pointer transition-colors text-[11px]",
                              isActive
                                ? "bg-[#181a20] text-slate-100 font-medium"
                                : "text-slate-500 hover:text-slate-300 hover:bg-[#12141a]/30"
                            )}
                          >
                            <span className="truncate max-w-[130px]">{conv.title}</span>
                            {/* Blue dot indicator matching Image 1 */}
                            {conv.hasBlueDot && (
                              <span className="size-1.5 rounded-full bg-[#58a6ff] shrink-0 ml-1.5 shadow-sm shadow-[#58a6ff]/50" />
                            )}
                          </div>
                        )
                      })}
                      {project === '.openclaw' && (
                        <div
                          onClick={() => alert('See all 9 conversations')}
                          className="py-1 px-2.5 text-[10px] text-[#58a6ff]/70 hover:text-[#58a6ff] cursor-pointer"
                        >
                          See all (9)
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {/* 3. Bottom Sidebar Area */}
      <div className="p-2 border-t border-[#1a1c23]/20 bg-[#0a0a0c] flex items-center justify-between gap-1">
        <button
          onClick={() => {
            const ev = new CustomEvent('open-settings')
            window.dispatchEvent(ev)
          }}
          className="flex items-center gap-2 px-3 py-1.5 rounded-md hover:bg-[#181a20] text-[11px] text-slate-500 hover:text-slate-200 transition-colors font-medium cursor-pointer"
        >
          <Settings className="size-3.5" />
          Settings
        </button>

        {/* Mode Switcher to File Explorer */}
        <button
          onClick={() => alert('Explorer not implemented')}
          title="Switch to File Explorer"
          className="p-1.5 rounded-md hover:bg-[#181a20] text-slate-600 hover:text-slate-300 transition-colors cursor-pointer"
        >
          <FolderClosed className="size-3.5" />
        </button>
      </div>
    </div>
  )
}
