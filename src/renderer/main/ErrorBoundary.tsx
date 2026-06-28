import { Component, type ErrorInfo, type ReactNode } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { AlertOctagon, RefreshCw, LayoutDashboard, ChevronRight, Copy } from 'lucide-react'

interface Props {
  children: ReactNode
  fallback?: ReactNode
  featureName?: string
  setView?: (view: string) => void
}

interface State {
  hasError: boolean
  error: Error | null
  detailsOpen: boolean
  errorId: string
}

function generateErrorId(): string {
  return `err-${Math.random().toString(36).slice(2, 10)}`
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = {
    hasError: false,
    error: null,
    detailsOpen: false,
    errorId: generateErrorId(),
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error, errorId: generateErrorId() }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[ErrorBoundary${this.props.featureName ? `:${this.props.featureName}` : ''}]`, error, info.componentStack)
  }

  handleCopyError = () => {
    const { error, errorId } = this.state
    if (!error) return
    const text = `Error ${errorId}\n${error.message}\n\n${error.stack ?? ''}`
    navigator.clipboard.writeText(text).catch(() => { /* clipboard unavailable */ })
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) return this.props.fallback
      const { error, detailsOpen, errorId } = this.state
      return (
        <div className="eb-fallback" role="alert">
          <motion.div
            className="eb-illustration"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ type: 'spring', stiffness: 260, damping: 28 }}
          >
            <AlertOctagon width={56} height={56} />
          </motion.div>

          <motion.h2
            className="eb-title"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.05, type: 'spring', stiffness: 260, damping: 28 }}
          >
            Something went wrong
          </motion.h2>

          <motion.p
            className="eb-desc"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.1 }}
          >
            A component{this.props.featureName ? ` in the ${this.props.featureName} view` : ''} crashed unexpectedly.
            Here&apos;s what you can do:
          </motion.p>

          <motion.div
            className="eb-actions"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.15, type: 'spring', stiffness: 260, damping: 28 }}
          >
            <button
              className="eb-btn-primary"
              onClick={() => this.setState({ hasError: false, error: null, errorId: generateErrorId() })}
            >
              <RefreshCw width={14} height={14} />
              Try Again
            </button>
            {this.props.setView && (
              <button className="eb-btn-secondary" onClick={() => this.props.setView!('dashboard')}>
                <LayoutDashboard width={14} height={14} />
                Go to Dashboard
              </button>
            )}
          </motion.div>

          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.2 }}
          >
            <button
              className={`eb-details-toggle ${detailsOpen ? 'open' : ''}`}
              onClick={() => this.setState({ detailsOpen: !detailsOpen })}
            >
              <ChevronRight width={14} height={14} className="chevron" />
              Show error details
            </button>
          </motion.div>

          <AnimatePresence>
            {detailsOpen && (
              <motion.div
                className="eb-details"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.2 }}
              >
                {error?.message && <div className="eb-detail-msg">{error.message}</div>}
                {error?.stack && <pre className="eb-detail-stack">{error.stack}</pre>}
              </motion.div>
            )}
          </AnimatePresence>

          <div className="eb-id-row">
            <span className="eb-id">{errorId}</span>
            <button className="eb-copy-btn" onClick={this.handleCopyError} aria-label="Copy error details">
              <Copy width={12} height={12} />
              Copy
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}
