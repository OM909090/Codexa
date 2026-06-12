import { useState } from 'react'

interface ToolCallChipProps {
  toolName: string
  toolInput?: Record<string, unknown>
  toolResult?: string
  isError?: boolean
  durationMs?: number
}

const TOOL_ICONS: Record<string, string> = {
  read_file: '📖',
  write_file: '✏️',
  run_command: '⚡',
  search_codebase: '🔍',
  list_directory: '📁',
  fetch_url: '🌐',
  spawn_subagent: '🤖',
  edit_file: '✏️',
  create_file: '📄',
  delete_file: '🗑️',
}

export function ToolCallChip({ toolName, toolInput, toolResult, isError, durationMs }: ToolCallChipProps) {
  const [expanded, setExpanded] = useState(false)
  const durationSec = durationMs ? (durationMs / 1000).toFixed(1) : null

  const icon = TOOL_ICONS[toolName] ?? '🔧'
  const isRunning = !toolResult && !isError
  
  const borderColor = isError
    ? 'border-[var(--accent-red)]'
    : toolResult
      ? 'border-[var(--accent-green)]'
      : 'border-[var(--accent-blue)]'

  const statusText = isError
    ? 'text-[var(--accent-red)]'
    : toolResult
      ? 'text-[var(--accent-green)]'
      : 'text-[var(--accent-blue)]'

  // Format a short summary of the input arguments
  let inputSummary = ''
  if (toolInput && Object.keys(toolInput).length > 0) {
    try {
      const values = Object.values(toolInput)
      inputSummary = String(values[0])
      if (inputSummary.length > 40) inputSummary = inputSummary.substring(0, 40) + '...'
    } catch {
      inputSummary = '{...}'
    }
  }

  return (
    <div className="my-1.5 animate-step-in">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-3 px-3 py-2.5 bg-[var(--bg-mantle)] hover:bg-[var(--bg-surface0)] border border-[var(--border-subtle)] rounded-xl transition-colors text-left"
      >
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <div className="flex items-center justify-center w-6 h-6 rounded-md bg-[var(--bg-surface0)] border border-[var(--border-default)] shrink-0">
            <span className="text-[11px]">{icon}</span>
          </div>
          <span className="text-[12px] font-semibold text-[var(--text-primary)] shrink-0">{toolName}</span>
          {inputSummary && (
            <span className="text-[11px] text-[var(--text-faint)] font-mono truncate max-w-[200px] ml-1">
              {inputSummary}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {durationSec && <span className="text-[10px] text-[var(--text-faint)] font-mono">{durationSec}s</span>}
          <div className="flex items-center justify-center w-5 h-5">
            {isRunning ? (
              <svg className={`w-4 h-4 ${statusText} animate-spin`} fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
              </svg>
            ) : isError ? (
              <svg className={`w-3.5 h-3.5 ${statusText}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            ) : (
              <svg className={`w-3.5 h-3.5 ${statusText}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            )}
          </div>
        </div>
      </button>

      {/* Expandable content */}
      <div
        className="overflow-hidden transition-all duration-300"
        style={{
          maxHeight: expanded ? '500px' : '0',
          opacity: expanded ? 1 : 0,
          marginTop: expanded ? '4px' : '0'
        }}
      >
        <div className="p-3 bg-[var(--bg-mantle)] border border-[var(--border-subtle)] rounded-xl space-y-2">
          {toolInput && Object.keys(toolInput).length > 0 && (
            <div>
              <div className="text-[10px] font-semibold text-[var(--text-faint)] uppercase tracking-wider mb-1">Input</div>
              <pre className="px-3 py-2 rounded-lg bg-[var(--bg-crust)] text-[11px] text-[var(--text-secondary)] font-mono overflow-x-auto max-h-32 scroll-hover border border-[var(--border-default)]">
                {JSON.stringify(toolInput, null, 2)}
              </pre>
            </div>
          )}
          {toolResult && (
            <div>
              <div className="text-[10px] font-semibold text-[var(--text-faint)] uppercase tracking-wider mb-1">Output</div>
              <pre className={`px-3 py-2 rounded-lg text-[11px] font-mono overflow-x-auto max-h-48 scroll-hover border ${
                isError
                  ? 'bg-[var(--accent-red)]/10 text-[var(--accent-red)] border-[var(--accent-red)]/20'
                  : 'bg-[var(--bg-crust)] text-[var(--text-secondary)] border-[var(--border-default)]'
              }`}>
                {toolResult}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
