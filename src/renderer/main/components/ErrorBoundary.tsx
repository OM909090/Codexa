import { Component, type ErrorInfo, type ReactNode } from 'react'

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
    console.error('[ui] render error caught by ErrorBoundary:', error, info.componentStack)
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
          color: '#ededf0',
          background: '#09090b',
          fontFamily: 'Inter, system-ui, sans-serif'
        }}
      >
        <h1 style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>Something broke in the UI</h1>
        <p style={{ fontSize: 13, opacity: 0.7, maxWidth: 520, margin: 0, wordBreak: 'break-word' }}>
          {error.message || 'An unexpected error occurred while rendering.'}
        </p>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            onClick={this.reset}
            style={{ padding: '8px 16px', borderRadius: 8, border: '1px solid #333', background: '#1a1a1e', color: '#ededf0', cursor: 'pointer' }}
          >
            Try again
          </button>
          <button
            type="button"
            onClick={this.reload}
            style={{ padding: '8px 16px', borderRadius: 8, border: 'none', background: '#ededf0', color: '#09090b', cursor: 'pointer' }}
          >
            Reload app
          </button>
        </div>
      </div>
    )
  }
}
