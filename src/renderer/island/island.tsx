import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import { installClientLogging } from '../clientLog'
import { ErrorBoundary } from '../main/components/ErrorBoundary'
import { applyThemePreference, readStoredThemePreference } from '../main/lib/theme'
import { IslandView } from './IslandView'

// The island is the always-on-top voice surface: an unguarded render throw here
// blanked it permanently with nothing on disk. Logging + a boundary make it
// recoverable. No toast hook — the island has no toast region.
installClientLogging('island')

// Apply the theme BEFORE React renders, from the same localStorage mirror the
// main window writes whenever the setting changes (lib/theme.ts). Without
// this the island stayed dark after the theme batch, even for Light users.
// IslandView also re-applies it whenever settings load or change, so a
// 'system' preference follows the OS here too.
applyThemePreference(readStoredThemePreference() ?? 'dark')

const container = document.getElementById('root')
if (!container) throw new Error('Root container #root not found')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <IslandView />
    </ErrorBoundary>
  </StrictMode>
)
