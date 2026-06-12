import React from 'react'
import type { AgentStatus } from '../../store/agentRuntimeStore'

export interface LiveAgentStep {
  id: string
  name: string
  input: Record<string, unknown>
  result?: string
  isError?: boolean
  durationMs?: number
  startedAt: number
}

interface AgentStepLogProps {
  steps: LiveAgentStep[]
  status: AgentStatus
  currentThought: string
  isStreaming: boolean
}

function formatStepLabel(step: LiveAgentStep): string {
  const input = step.input ?? {}
  switch (step.name) {
    case 'read_file':
      return `Read ${String(input.path ?? input.file ?? 'file')}`
    case 'write_file':
      return `Edited ${String(input.path ?? 'file')}`
    case 'run_command':
      return `Ran ${String(input.command ?? 'command').slice(0, 60)}`
    case 'browser_navigate':
      return `Navigate ${String(input.url ?? '')}`
    case 'browser_click':
      return `Click ${String(input.selector ?? input.description ?? 'element')}`
    case 'browser_type':
      return `Type into ${String(input.selector ?? 'field')}`
    case 'browser_screenshot':
      return 'Capture screenshot'
    case 'search_codebase':
      return `Search "${String(input.query ?? '').slice(0, 40)}"`
    case 'list_directory':
      return `List ${String(input.path ?? '.')}`
    case 'spawn_subagent':
      return `Spawn ${String(input.name ?? 'subagent')}`
    default:
      return `${step.name}(${JSON.stringify(input).slice(0, 48)})`
  }
}

function statusIcon(step: LiveAgentStep, running: boolean) {
  if (running && !step.result) return '◐'
  if (step.isError) return '✕'
  if (step.result) return '●'
  return '○'
}

export function AgentStepLog({ steps, status, currentThought, isStreaming }: AgentStepLogProps) {
  if (steps.length === 0 && !isStreaming) return null

  return (
    <div className="px-3 py-2 space-y-1 border-t border-[var(--border-subtle)] bg-[var(--bg-mantle)]/50">
      {steps.map((step) => {
        const running = isStreaming && status === 'running' && !step.result
        return (
          <div
            key={step.id}
            className="flex items-start gap-2 text-[12px] leading-snug animate-step-in group"
          >
            <span
              className={`shrink-0 w-4 text-center font-mono text-[10px] mt-0.5 ${
                step.isError
                  ? 'text-[var(--text-secondary)]'
                  : running
                    ? 'text-white animate-pulse'
                    : 'text-[var(--text-muted)]'
              }`}
            >
              {statusIcon(step, running)}
            </span>
            <div className="flex-1 min-w-0">
              <span className="text-[var(--text-secondary)] group-hover:text-white transition-colors">
                {formatStepLabel(step)}
              </span>
              {step.durationMs != null && step.durationMs > 0 && (
                <span className="text-[10px] text-[var(--text-faint)] font-mono ml-2">
                  {(step.durationMs / 1000).toFixed(1)}s
                </span>
              )}
            </div>
          </div>
        )
      })}

      {isStreaming && status === 'running' && currentThought && steps.length === 0 && (
        <div className="flex items-center gap-2 text-[12px] text-[var(--text-muted)]">
          <span className="w-4 text-center animate-pulse">◐</span>
          <span className="truncate">{currentThought.slice(0, 120)}</span>
        </div>
      )}
    </div>
  )
}
