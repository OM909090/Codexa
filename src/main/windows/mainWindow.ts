import { BrowserWindow } from 'electron'
import { join } from 'node:path'
import { applyWindowLockdown } from './lockdown'
import { attachContextMenu } from './contextMenu'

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
      // The preload uses ONLY contextBridge + ipcRenderer (no Node APIs), so it
      // runs fine under the sandbox — which limits the renderer's blast radius
      // if it's ever compromised.
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required'
    }
  })

  win.once('ready-to-show', () => win.show())

  // Navigation/webview/cert lockdown: the renderer hosts a privileged preload
  // bridge (writeFile, createTerminal, …), so a top-level navigation to an
  // arbitrary page would run that page WITH the bridge = RCE. applyWindowLockdown
  // pins navigation to the app's own entry files (not any file://), diverts
  // external links to the OS browser, blocks <webview>, and rejects bad certs.
  // Attached BEFORE loadURL so the very first navigation is already guarded.
  applyWindowLockdown(win)

  // Native right-click clipboard menu (Cut/Copy/Paste/Select All) for text
  // fields and selections — compact, only the items relevant to what was clicked.
  attachContextMenu(win)

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}
