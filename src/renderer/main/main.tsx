import React from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import '../aurora.css'
import './dashboard.css'
import './aurora-chrome.css'
import './aurora-chat.css'
import './aurora-composer.css'
import './workspaces/code/code.css'
import './workspaces/code/aurora-code.css'
import './aurora-settings.css'
import { App } from './App'
import { ErrorBoundary } from './ErrorBoundary'

const root = document.getElementById('root')
if (!root) throw new Error('Root element not found')

createRoot(root).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
)
