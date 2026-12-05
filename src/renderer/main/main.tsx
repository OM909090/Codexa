import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import { installClientLogging } from '../clientLog'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { pushToast } from './components/Toast'

// Install the renderer log sink + `error`/`unhandledrejection` backstop BEFORE
// React mounts, so a throw during the very first render is still recorded. The
// main window has a toast region, so crashes are surfaced as well as logged.
installClientLogging('main', (message) => pushToast(message, 'error', 8000))

const container = document.getElementById('root')
if (!container) throw new Error('Root container #root not found')

import { applyThemePreference, readStoredThemePreference } from './lib/theme'

// Apply the theme BEFORE React renders, from the localStorage mirror written
// by App whenever the setting changes. Without this, Light/System-light users
// would flash the hardcoded dark theme on every boot until settings load.
// Default (no mirror yet) stays dark, matching index.html's data-theme="dark".
applyThemePreference(readStoredThemePreference() ?? 'dark')

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>
)
