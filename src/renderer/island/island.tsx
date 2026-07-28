import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import { installClientLogging } from '../clientLog'
import { ErrorBoundary } from '../main/components/ErrorBoundary'
import { IslandView } from './IslandView'

// The island is the always-on-top voice surface: an unguarded render throw here
// blanked it permanently with nothing on disk. Logging + a boundary make it
// recoverable. No toast hook — the island has no toast region.
installClientLogging('island')

const container = document.getElementById('root')
if (!container) throw new Error('Root container #root not found')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <IslandView />
    </ErrorBoundary>
  </StrictMode>
)
