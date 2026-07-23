import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { OverlayView } from './OverlayView'
import './overlay.css'

const container = document.getElementById('root')
if (!container) throw new Error('Root container #root not found')

createRoot(container).render(
  <StrictMode>
    <OverlayView />
  </StrictMode>
)
