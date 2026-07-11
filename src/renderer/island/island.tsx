import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import { IslandView } from './IslandView'

const container = document.getElementById('root')
if (!container) throw new Error('Root container #root not found')

createRoot(container).render(
  <StrictMode>
    <IslandView />
  </StrictMode>
)
