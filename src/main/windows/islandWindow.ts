import { join } from 'node:path'
import { BrowserWindow, screen } from 'electron'
import { createLogger } from '@shared/logger'

const log = createLogger('island-window')

const RENDERER_URL = process.env['ELECTRON_RENDERER_URL']

const ISLAND_W = 420
const ISLAND_H = 220 // tall enough for the expanded panel; content sits in a transparent body

/**
 * The Dynamic Island: a frameless, transparent, always-on-top pill snapped to
 * top-center of the primary display. On Linux/X11 transparency + alwaysOnTop are
 * generally reliable; under some Wayland compositors transparency may fall back
 * to opaque (handled gracefully by the renderer's solid pill background).
 */
export function createIslandWindow(): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay()
  const x = Math.round(workArea.x + (workArea.width - ISLAND_W) / 2)
  const y = workArea.y + 8

  const win = new BrowserWindow({
    width: ISLAND_W,
    height: ISLAND_H,
    x,
    y,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // The island hosts the live mic-capture + TTS-playback pipeline. Chromium
      // throttles (and can suspend audio in) hidden/occluded renderers, which
      // silently kills voice capture when the pill isn't focused — disable it.
      backgroundThrottling: false
    }
  })

  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  // Forward the island renderer's console into the main-process stdout so voice
  // capture/playback diagnostics ([island] …) are visible in the app logs.
  win.webContents.on('console-message', (...args: unknown[]) => {
    // Electron ≥35 passes a single details object; older passes positional args.
    const first = args[0]
    const message =
      first && typeof first === 'object' && 'message' in first
        ? String((first as { message: unknown }).message)
        : String(args[1] ?? '')
    if (message.includes('[island]')) log.info(`[island-renderer] ${message}`)
  })

  // Block navigation to untrusted origins
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  if (RENDERER_URL) {
    win.loadURL(`${RENDERER_URL}/island.html`)
  } else {
    win.loadFile(join(__dirname, '../renderer/island.html'))
  }

  return win
}
