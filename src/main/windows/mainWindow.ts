import { join } from 'node:path'
import { BrowserWindow, session, shell } from 'electron'

const RENDERER_URL = process.env['ELECTRON_RENDERER_URL']

export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    show: false,
    // Frameless + transparent so the renderer paints its own rounded, floating
    // window with custom traffic-light controls (matches the reference design).
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    title: 'Codexa',
    hasShadow: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  })

  win.on('ready-to-show', () => win.show())

  win.webContents.on('will-navigate', (e) => e.preventDefault())

  const connectSrc = RENDERER_URL
    ? "'self' ws://localhost:* ws://127.0.0.1:* http://127.0.0.1:8880 http://127.0.0.1:8881"
    : "'self' ws://127.0.0.1:8880 ws://127.0.0.1:8881 http://127.0.0.1:8880 http://127.0.0.1:8881"

  // CSP: inject Content-Security-Policy header on every response
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src ${connectSrc}; media-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`
        ]
      }
    })
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    // H-3: only forward http(s) URLs to the OS browser. Refuse any custom
    // protocol (mailto:, javascript:, intent:, ms-cxh:, etc.) and any non-http
    // scheme so a prompt-injected renderer can't trigger external handlers.
    try {
      const u = new URL(url)
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        shell.openExternal(url)
      }
    } catch {
      // malformed URL — deny
    }
    return { action: 'deny' }
  })

  if (RENDERER_URL) {
    win.loadURL(`${RENDERER_URL}/index.html`)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}
