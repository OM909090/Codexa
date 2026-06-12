import type { ChatSession } from '../../llm/types'

interface ChatTabsProps {
  sessions: ChatSession[]
  activeSessionId: string | null
  onSelectSession: (id: string) => void
  onCloseSession: (id: string) => void
  onNewSession: () => void
}

export function ChatTabs({ sessions, activeSessionId, onSelectSession, onCloseSession, onNewSession }: ChatTabsProps) {
  return (
    <div className="flex items-center gap-1 px-3 py-1 border-b border-[var(--border-default)] bg-[var(--bg-mantle)] overflow-x-auto select-none scroll-hover">
      {sessions.map((s) => {
        const isSelected = s.id === activeSessionId
        const provider = s.model?.provider
        const providerColor = provider === 'anthropic'
          ? 'var(--provider-anthropic)'
          : provider === 'openai'
            ? 'var(--provider-openai)'
            : provider === 'openrouter'
              ? 'var(--provider-openrouter)'
              : 'var(--accent-blue)'

        const displayModelName = s.model?.name?.split('/')?.pop()?.split(':')?.[0] || s.model?.name || 'Model'

        return (
          <div
            key={s.id}
            onClick={() => onSelectSession(s.id)}
            className={`group flex items-center gap-2 px-3 py-1.5 rounded-t-md text-xs cursor-pointer min-w-0 shrink-0 transition-all duration-200 border-b-2 animate-slide-up ${
              isSelected
                ? 'bg-[var(--bg-base)] text-[var(--text-primary)] border-[var(--accent-mauve)]'
                : 'text-[var(--text-muted)] border-transparent hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
            }`}
          >
            {/* Provider Dot */}
            <span 
              className="w-1.5 h-1.5 rounded-full shrink-0 transition-transform duration-200 group-hover:scale-125" 
              style={{ backgroundColor: providerColor }}
            />
            
            {/* Title */}
            <span className="truncate max-w-[110px] font-medium">{s.title || 'New Session'}</span>
            
            {/* Model Pill */}
            <span 
              className="text-[9px] px-1.5 py-0.5 rounded-full shrink-0 font-mono"
              style={{ 
                backgroundColor: `${providerColor}15`, 
                color: providerColor,
                border: `1px solid ${providerColor}25`
              }}
            >
              {displayModelName}
            </span>
            
            {/* Close Button */}
            <button
              onClick={(e) => { 
                e.stopPropagation()
                onCloseSession(s.id) 
              }}
              className="text-[var(--text-subtle)] hover:text-[var(--accent-red)] flex items-center justify-center w-4 h-4 rounded-full hover:bg-[var(--bg-surface0)] transition-all duration-150 transform hover:scale-110 active:scale-90 ml-1"
            >
              ✕
            </button>
          </div>
        )
      })}
      
      {/* New Session Button */}
      <button
        onClick={onNewSession}
        className="flex items-center justify-center w-6 h-6 rounded-md text-[var(--text-subtle)] hover:text-[var(--accent-mauve)] hover:bg-[var(--bg-surface0)] shrink-0 transition-all duration-150 transform active:scale-95 ml-1 text-sm border border-transparent hover:border-[var(--border-default)]"
        title="New Chat Session"
      >
        +
      </button>
    </div>
  )
}

