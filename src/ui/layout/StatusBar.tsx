import React from 'react'
import { useEditorStore } from '../../store/editorStore'
import { useSessionStore } from '../../store/sessionStore'
import { useUIStore } from '../../store/uiStore'

export const StatusBar: React.FC = () => {
  const cursorPosition = useEditorStore((s) => s.cursorPosition)
  const activeFilePath = useEditorStore((s) => s.activeFilePath)
  const projectName = useUIStore((s) => s.projectName)
  const workspaceView = useUIStore((s) => s.workspaceView)
  const activeSession = useSessionStore((s) => s.activeSession)
  const contextWindowState = useSessionStore((s) => s.contextWindowState)
  const isStreaming = useSessionStore((s) => s.isStreaming)

  const lang = activeFilePath?.split('.').pop()?.toLowerCase() ?? ''
  const langLabel = lang ? lang.toUpperCase() : ''

  const ctxPercent = contextWindowState?.utilizationPercent ?? 0
  const ctxBarColor =
    ctxPercent > 80
      ? 'var(--accent-red)'
      : ctxPercent > 50
        ? 'var(--accent-yellow)'
        : 'var(--accent-green)'

  const providerColor = activeSession?.model?.provider === 'anthropic'
    ? 'var(--provider-anthropic)'
    : activeSession?.model?.provider === 'openai'
      ? 'var(--provider-openai)'
      : activeSession?.model?.provider === 'openrouter'
        ? 'var(--provider-openrouter)'
        : 'var(--accent-blue)'

  const viewLabel =
    workspaceView === 'editor'
      ? 'Editor'
      : workspaceView === 'browser'
        ? 'Browser'
        : workspaceView === 'desktop'
          ? 'Desktop'
          : 'Agent'

  return (
    <div className="flex items-center justify-between bg-[var(--bg-mantle)] border-t border-[var(--border-subtle)] px-2 select-none"
      style={{ height: 'var(--statusbar-h)' }}
    >
      {/* LEFT */}
      <div className="flex items-center gap-0">
        {/* Current view badge */}
        <button className="flex items-center gap-1.5 px-2 h-6 text-[10px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors">
          <span className="capitalize">{viewLabel}</span>
        </button>

        {/* Context window */}
        {contextWindowState && activeSession && (
          <button className="flex items-center gap-1.5 px-2 h-6 text-[10px] hover:bg-[var(--bg-hover)] transition-colors group">
            <div className="token-bar w-12">
              <div
                className="token-bar-fill"
                style={{
                  width: `${Math.min(ctxPercent, 100)}%`,
                  backgroundColor: ctxBarColor,
                }}
              />
            </div>
            <span className="font-mono text-[var(--text-muted)] group-hover:text-[var(--text-primary)] transition-colors">
              {Math.round(ctxPercent)}%
            </span>
          </button>
        )}

        {/* Model name */}
        {activeSession && (
          <button className="flex items-center gap-1.5 px-2 h-6 text-[10px] hover:bg-[var(--bg-hover)] transition-colors">
            <span className="dot" style={{ background: providerColor, width: 5, height: 5 }} />
            <span className="text-[var(--text-muted)] font-mono truncate max-w-[120px]">
              {activeSession.model.name}
            </span>
          </button>
        )}

        {/* Streaming indicator */}
        {isStreaming && (
          <button className="flex items-center gap-1.5 px-2 h-6 text-[10px] text-[var(--accent-mauve)] animate-fade-in">
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full rounded-full bg-[var(--accent-mauve)] opacity-75 animate-ping" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[var(--accent-mauve)]" />
            </span>
            <span className="font-medium">streaming</span>
          </button>
        )}

        {/* Project name */}
        {projectName && (
          <button className="flex items-center gap-1 px-2 h-6 text-[10px] text-[var(--text-faint)] hover:text-[var(--text-muted)] hover:bg-[var(--bg-hover)] transition-colors max-w-[140px] truncate">
            <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 1h5l1 1.5H14.5l.5.5v11l-.5.5h-13l-.5-.5v-12.5L1.5 1z"/></svg>
            <span>{projectName}</span>
          </button>
        )}
      </div>

      {/* RIGHT */}
      <div className="flex items-center gap-0">
        {cursorPosition && (
          <button className="px-2 h-6 text-[10px] font-mono text-[var(--text-faint)] hover:text-[var(--text-muted)] hover:bg-[var(--bg-hover)] transition-colors">
            Ln {cursorPosition.line}, Col {cursorPosition.column}
          </button>
        )}
        {langLabel && (
          <button className="px-2 h-6 text-[10px] font-mono text-[var(--text-faint)] hover:text-[var(--text-muted)] hover:bg-[var(--bg-hover)] transition-colors">
            {langLabel}
          </button>
        )}
        <button className="px-2 h-6 text-[10px] font-mono text-[var(--text-faint)] hover:text-[var(--text-muted)] hover:bg-[var(--bg-hover)] transition-colors">
          UTF-8
        </button>
      </div>
    </div>
  )
}
