import * as React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './components/error-boundary'
import './styles/globals.css'
// CRITICAL: Configure Monaco to use local bundle instead of CDN fetch (must run before any Monaco component mounts)
import '@/lib/monaco-config'

const root = document.getElementById('root')
if (!root) throw new Error('Root element not found')

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
)
