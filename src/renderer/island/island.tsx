import React from 'react'
import { createRoot } from 'react-dom/client'
import '../theme.css'
import '../aurora.css'
import './island.css'
import './aurora-island.css'
import { Island } from './IslandView'

const root = document.getElementById('root')
if (!root) throw new Error('Root element not found')

createRoot(root).render(
  <React.StrictMode>
    <Island />
  </React.StrictMode>
)
