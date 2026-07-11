import { BrowserWindow, shell } from 'electron'
import { join } from 'node:path'

/**
 * Creates the main workspace window. Frameless (the renderer draws its own
 * titlebar + traffic-light controls) with a context-isolated preload bridge.
 */
export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 832,
    minWidth: 880,
    minHeight: 560,
    show: false,
    frame: false,
    backgroundColor: '#09090b',
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      autoplayPolicy: 'no-user-gesture-required'
    }
  })

  win.once('ready-to-show', () => win.show())

  // Lock down top-level navigation. The renderer hosts a privileged preload
  // bridge (writeFile, createTerminal, …), so a link click / injected markdown
  // anchor that top-level-navigates this window to an arbitrary page would run
  // that page WITH the bridge = RCE. Keep the window pinned to the app origin
  // and divert any external navigation / popup to the OS browser instead.
  const appOrigin = process.env.ELECTRON_RENDERER_URL
  const isAppUrl = (url: string): boolean => {
    if (url.startsWith('file://')) return true // packaged renderer
    if (appOrigin && url.startsWith(appOrigin)) return true // dev server
    return false
  }
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}
