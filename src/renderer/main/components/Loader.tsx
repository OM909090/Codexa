import './Loader.css'

export interface LoaderProps {
  /** Primary line (what's happening). */
  title?: string
  /** Secondary line (reassurance / detail). */
  subtitle?: string
  size?: 'sm' | 'md' | 'lg'
  className?: string
}

/**
 * A calm, brand-tinted spinner with a title/subtitle — shown while the app
 * boots and restores its sessions from disk. Pure CSS animation (no motion dep)
 * so it renders the instant the renderer paints and is frozen automatically
 * under prefers-reduced-motion (theme.css global rule).
 */
export function Loader({
  title = 'Starting Codexa…',
  subtitle = 'Restoring your workspaces',
  size = 'md',
  className
}: LoaderProps) {
  return (
    <div className={`cdx-loader cdx-loader--${size} ${className ?? ''}`.trim()} role="status" aria-live="polite">
      <div className="cdx-loader__rings" aria-hidden="true">
        <span className="cdx-loader__ring cdx-loader__ring--outer" />
        <span className="cdx-loader__ring cdx-loader__ring--mid" />
        <span className="cdx-loader__ring cdx-loader__ring--inner" />
        <span className="cdx-loader__core" />
      </div>
      <div className="cdx-loader__text">
        <p className="cdx-loader__title">{title}</p>
        {subtitle && <p className="cdx-loader__subtitle">{subtitle}</p>}
      </div>
    </div>
  )
}

Loader.displayName = 'Loader'
