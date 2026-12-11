import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Web preview dev server configuration (port 3000).
 * Desktop Electron builds continue to use `electron.vite.config.ts`.
 */
export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    hmr: false
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true
  }
})
