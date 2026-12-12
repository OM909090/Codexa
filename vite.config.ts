import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * In Vite web-preview dev mode, `@vitejs/plugin-react` injects an inline React
 * Refresh preamble and `localhost:3000` runs over HTTP. Removing the strict
 * Electron-only `<meta http-equiv="Content-Security-Policy">` exclusively for
 * the web preview server prevents inline preamble / `upgrade-insecure-requests`
 * breakage while keeping `src/renderer/index.html` and Electron production
 * builds strictly locked down.
 */
function webPreviewCspPlugin(): Plugin {
  return {
    name: 'codexa-web-preview-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace(/<meta\s+http-equiv=["']Content-Security-Policy["'][\s\S]*?\/>/i, '')
    }
  }
}

const devHost =
  process.env.VITE_HOST?.trim() ||
  (process.env.K_SERVICE || process.env.CLOUD_RUN_TIMEOUT_SECONDS ? '0.0.0.0' : '127.0.0.1')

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
  plugins: [webPreviewCspPlugin(), react()],
  server: {
    host: devHost,
    port: 3000,
    strictPort: true,
    allowedHosts: true,
    hmr: false
  },
  preview: {
    host: devHost,
    port: 3000,
    strictPort: true,
    allowedHosts: true
  }
})
