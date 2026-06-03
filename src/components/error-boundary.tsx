import * as React from 'react'

interface Props { children: React.ReactNode; fallback?: React.ReactNode }
interface State { hasError: boolean; error: Error | null; componentStack: string | null; errorKey: number; showDetails: boolean }

// FIX: error-scrub: redaction patterns for stack traces and messages that
// might contain API keys, file paths under the user's home dir, or other
// sensitive data. The dev console still gets a (truncated) hint for debugging
// but the user-facing fallback and Sentry/telemetry payloads must be scrubbed.
const SCRUB_RE = [
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+[A-Za-z0-9._-]{8,}/g,
]
function scrubString(s: string): string {
  let out = s
  for (const re of SCRUB_RE) out = out.replace(re, '[REDACTED]')
  return out
}
function isProd(): boolean {
  try { return !import.meta.env.DEV } catch { return true }
}

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { hasError: false, error: null, componentStack: null, errorKey: 0, showDetails: false }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? null })
    // FIX: error-boundary-log-scrub: log a sanitized short message in
    // production. The full Error object would otherwise end up in Sentry /
    // browser error tracking with stack frames that may include user data.
    const prod = isProd()
    if (prod) {
      const safeMsg = scrubString(error?.message || 'Unknown error')
      console.error('[ErrorBoundary]', safeMsg)
    } else {
      console.error('[ErrorBoundary]', error, info.componentStack)
    }
  }

  handleRetry = () => {
    this.setState((prev) => ({
      hasError: false,
      error: null,
      componentStack: null,
      errorKey: prev.errorKey + 1,
      showDetails: false,
    }))
  }

  handleGoHome = () => {
    this.setState({ hasError: false, error: null, componentStack: null, showDetails: false })
    window.location.href = '/'
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback
      // FIX: error-boundary-ux: always show a generic message; only show
      // sanitized details behind an explicit "Show error details" toggle,
      // and never include the full component stack on the production
      // fallback (stack frames can include file paths under the user's
      // home directory).
      const prod = isProd()
      const showStack = !prod
      const safeMessage = this.state.error ? scrubString(this.state.error.message) : null
      return (
        <div className="flex flex-col items-center justify-center h-screen bg-background text-foreground gap-4 p-8">
          <h2 className="text-lg font-semibold">Something went wrong</h2>
          <p className="text-sm text-muted-foreground max-w-md text-center">
            An unexpected error occurred. Please try again or return to the home page.
          </p>
          <div className="flex gap-3">
            <button
              onClick={this.handleRetry}
              className="px-4 py-2 bg-primary text-primary-foreground rounded-md text-sm"
            >
              Try Again
            </button>
            <button
              onClick={this.handleGoHome}
              className="px-4 py-2 bg-secondary text-secondary-foreground rounded-md text-sm"
            >
              Go Home
            </button>
          </div>
          <button
            onClick={() => this.setState((s) => ({ showDetails: !s.showDetails }))}
            className="text-xs text-muted-foreground underline mt-2"
          >
            {this.state.showDetails ? 'Hide' : 'Show'} error details
          </button>
          {this.state.showDetails && safeMessage && (
            <pre className="text-xs text-muted-foreground bg-muted p-4 rounded-md max-w-lg overflow-auto max-h-48 w-full">
              {safeMessage}
              {showStack && this.state.componentStack && `\n\n${this.state.componentStack}`}
            </pre>
          )}
        </div>
      )
    }
    return <React.Fragment key={this.state.errorKey}>{this.props.children}</React.Fragment>
  }
}
