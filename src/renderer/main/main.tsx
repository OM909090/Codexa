import React from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import './Sidebar.css'
import './TopBar.css'
import './EmptyState.css'
import './ToolApprovalModal.css'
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