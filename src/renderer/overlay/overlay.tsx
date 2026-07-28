import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// The overlay is a FULLSCREEN layer shown while the agent drives the desktop and
// it previously loaded NO theme, so every `var(--cdx-*)` fell through to its
// literal fallback and the global `prefers-reduced-motion` block never applied —
// its animations ran unconditionally on top of the user's screen.
import '../theme.css'
import { installClientLogging } from '../clientLog'
import { ErrorBoundary } from '../main/components/ErrorBoundary'
import { OverlayView } from './OverlayView'
import './overlay.css'

installClientLogging('overlay')

const container = document.getElementById('root')
if (!container) throw new Error('Root container #root not found')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <OverlayView />
    </ErrorBoundary>
  </StrictMode>
)
