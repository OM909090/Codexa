import { Component, type ErrorInfo, type ReactNode } from 'react'
import { logClientError } from '../../clientLog'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
}

/**
 * Top-level React error boundary. Without one, a single render-time throw in
 * any view/component unmounts the entire tree and leaves a blank white window
 * with no way to recover but restarting the app. This catches the throw, shows
 * a minimal fallback with the error, and offers a reload so the user can get
 * back to work without losing the process.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Route through the client-log bridge so a render throw lands in the
    // persisted trace. A bare `console.error` here never reached disk, which is
    // exactly the class of invisible failure this boundary exists to catch.
    logClientError('ui.render', error.message, error)
    logClientError('ui.render', 'componentStack', (info.componentStack ?? '').slice(0, 400))
  }

  private reset = (): void => this.setState({ error: null })
  private reload = (): void => window.location.reload()

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    return (
      <div
        role="alert"
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
          gap: 16,
          padding: 32,
          textAlign: 'center',
          color: 'var(--cdx-text-primary, #ededf0)',
          background: 'var(--cdx-bg-void, #09090b)',
          fontFamily: 'var(--cdx-font-sans, Inter, system-ui, sans-serif)'
        }}
      >
        <h1 style={{ fontSize: 'var(--cdx-text-h3, 18px)', fontWeight: 600, margin: 0 }}>
          Something broke in the UI
        </h1>
        <p style={{ fontSize: 13, opacity: 0.7, maxWidth: 520, margin: 0, wordBreak: 'break-word' }}>
          {error.message || 'An unexpected error occurred while rendering.'}
        </p>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            onClick={this.reset}
            style={{
              padding: '8px 16px',
              borderRadius: 'var(--cdx-radius-md, 8px)',
              border: '1px solid var(--cdx-border-strong, #333)',
              background: 'var(--cdx-bg-raised, #1a1a1e)',
              color: 'var(--cdx-text-primary, #ededf0)',
              cursor: 'pointer'
            }}
          >
            Try again
          </button>
          <button
            type="button"
            onClick={this.reload}
            style={{
              padding: '8px 16px',
              borderRadius: 'var(--cdx-radius-md, 8px)',
              border: 'none',
              background: 'var(--cdx-accent-500, #ededf0)',
              color: 'var(--cdx-text-on-accent, #09090b)',
              cursor: 'pointer'
            }}
          >
            Reload app
          </button>
        </div>
      </div>
    )
  }
}
