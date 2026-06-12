import React from 'react'
import { useSessionStore } from '../../store/sessionStore'
import { useAgentRuntimeStore } from '../../store/agentRuntimeStore'

export const AgentPanelHeader: React.FC = () => {
  const title = useSessionStore((s) => s.activeSession?.title || 'New session')
  const modelName = useSessionStore((s) => s.activeSession?.model?.name)
  const isStreaming = useSessionStore((s) => s.isStreaming)
  const agentStatus = useAgentRuntimeStore((s) => s.status)

  const running = isStreaming || agentStatus === 'running'

  return (
    <div className="flex items-center justify-between h-9 px-3 border-b border-[var(--border-default)] bg-[var(--bg-mantle)] shrink-0">
      <div className="flex items-center gap-2 min-w-0">
        <span className="text-[13px] font-medium text-white truncate">{title}</span>
        {running && (
          <span className="text-[9px] px-1.5 py-0.5 rounded-full border border-white/25 text-white animate-pulse shrink-0">
            Running
          </span>
        )}
      </div>
      {modelName && (
        <span className="text-[10px] text-[var(--text-faint)] font-mono truncate max-w-[120px] shrink-0">
          {modelName}
        </span>
      )}
    </div>
  )
}
