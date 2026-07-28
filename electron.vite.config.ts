import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Two renderer windows (main workspace shell + dynamic island) and two preload
// bridges. Native deps (better-sqlite3) stay external and are required at runtime.
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    }
  },
  preload: {
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    },
    build: {
      rollupOptions: {
        // Sandboxed Electron preloads cannot require generated local chunks or
        // external npm deps. Keep one bundled preload and reuse it for both
        // windows so `window.codexa` is always installed.
        external: ['electron'],
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') }
    },
    plugins: [react()],
    build: {
      /**
       * Never inline an AudioWorklet module.
       *
       * Small assets are normally inlined as `data:` URLs, which is exactly wrong
       * for a worklet: `audioWorklet.addModule()` fetches a SCRIPT, so it answers
       * to the page's `script-src`, and both windows declare `script-src 'self'` —
       * which permits neither `data:` nor `blob:`. Inlined, every load failed with
       * `AbortError: Unable to load a worklet's module` and the microphone never
       * attached. Forcing it to a real emitted file makes it same-origin, so it
       * loads with no CSP concession. Everything else keeps Vite's default.
       */
      assetsInlineLimit: (filePath) => (filePath.endsWith('.worklet.js') ? false : undefined),
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          island: resolve(__dirname, 'src/renderer/island.html'),
          overlay: resolve(__dirname, 'src/renderer/overlay.html')
        }
      }
    }
  }
})
