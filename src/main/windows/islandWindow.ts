import { BrowserWindow, screen } from 'electron'
import { join } from 'node:path'

/**
 * Creates the dynamic-island window: a small, frameless, transparent,
 * always-on-top pill anchored to the top-centre of the primary display.
 * Hidden by default; shown on demand (persistent island mode / minimize).
 */
export function createIslandWindow(): BrowserWindow {
  const { width: screenW } = screen.getPrimaryDisplay().workAreaSize
  const w = 420
  const h = 220

  const win = new BrowserWindow({
    width: w,
    height: h,
    x: Math.round((screenW - w) / 2),
    y: 12,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // The island plays synthesized TTS via an <audio> element while it's
      // shown inactive (no user gesture). Without this, Chromium blocks
      // play() and spoken replies are silent though the pill shows "speaking".
      autoplayPolicy: 'no-user-gesture-required'
    }
  })

  win.setAlwaysOnTop(true, 'floating')

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void win.loadURL(`${devUrl}/island.html`)
  } else {
    void win.loadFile(join(__dirname, '../renderer/island.html'))
  }

  return win
}
