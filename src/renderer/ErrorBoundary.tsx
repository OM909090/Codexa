// src/renderer/ErrorBoundary.tsx
// Top-level React error boundary that catches render-time errors and shows
// a recoverable error screen instead of leaving the user with a blank app.

import React from 'react'

interface Props {
  children: React.ReactNode
}

interface State {
  hasError: boolean
  error: Error | null
  info: React.ErrorInfo | null
}

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false, error: null, info: null }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    this.setState({ error, info })
    // Surface the failure to the main process so it ends up in logs.
    try {
      window.agentAPI?.logRendererError?.({
        message: error.message,
        stack: error.stack,
        componentStack: info.componentStack,
      })
    } catch { /* swallow — best effort logging only */ }
    // eslint-disable-next-line no-console
    console.error('Renderer error boundary caught:', error, info)
  }

  handleReset = (): void => {
    this.setState({ hasError: false, error: null, info: null })
  }

  handleReload = (): void => {
    try { window.location.reload() } catch { /* ignore */ }
  }

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children

    return (
      <div className="h-screen w-screen flex flex-col items-center justify-center bg-[var(--bg-crust)] text-[var(--text-primary)] p-8 gap-4">
        <div className="w-16 h-16 rounded-2xl bg-[var(--bg-surface0)] flex items-center justify-center text-3xl">
          ⚠️
        </div>
        <div className="text-lg font-semibold">Something went wrong</div>
        <div className="text-[12px] text-[var(--text-muted)] max-w-md text-center">
          The renderer crashed. You can try resetting the UI state, or reload the window to fully recover.
        </div>
        {this.state.error && (
          <pre className="text-[10px] text-[var(--accent-red)] max-w-2xl max-h-40 overflow-auto p-3 bg-[var(--bg-base)] border border-[var(--border-default)] rounded font-mono whitespace-pre-wrap">
            {this.state.error.message}
            {this.state.error.stack ? `\n\n${this.state.error.stack.slice(0, 1000)}` : ''}
          </pre>
        )}
        <div className="flex gap-2 mt-2">
          <button
            onClick={this.handleReset}
            className="text-[11px] px-3 py-1.5 rounded-lg border border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
          >
            Reset UI
          </button>
          <button
            onClick={this.handleReload}
            className="text-[11px] px-3 py-1.5 rounded-lg bg-[var(--accent-blue-soft)] text-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/20 transition-colors"
          >
            Reload Window
          </button>
        </div>
      </div>
    )
  }
}
