import { BrowserWindow, screen } from 'electron'
import { join } from 'node:path'
import { applyWindowLockdown } from './lockdown'

/**
 * Full-screen, transparent, click-THROUGH, always-on-top overlay used to
 * visualize desktop control: a sparkling light-blue border while the agent is
 * driving, and (in foreground mode) an agent cursor that glides to each target.
 *
 * It never intercepts input — `setIgnoreMouseEvents(true, { forward: true })`
 * lets every click/scroll pass to the app underneath, so the overlay is purely
 * a visual trace layered over whatever the agent is controlling. Created hidden;
 * shown only while a desktop-control task is active.
 */
export function createOverlayWindow(): BrowserWindow {
  // Span the FULL virtual desktop (union of every display), not just the
  // primary — otherwise the "agent is controlling" border/cue is invisible on
  // secondary monitors while the agent acts there. Falls back to the primary
  // display's bounds when only one screen is present.
  const { x, y, width, height } = virtualScreenBounds()

  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    // Purely decorative + must never steal input/focus from the app the agent
    // is driving underneath.
    acceptFirstMouse: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  // Float above normal windows (incl. the always-on-top island) so the border
  // frames the whole screen; 'screen-saver' is the highest standard level.
  win.setAlwaysOnTop(true, 'screen-saver')
  // Visible on every virtual desktop / workspace and even over fullscreen apps,
  // so the "agent is controlling" cue is never hidden.
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  // The whole point: clicks fall through to the app beneath. `forward` still
  // lets the renderer receive move events for any future hover affordance.
  win.setIgnoreMouseEvents(true, { forward: true })

  // Same navigation/cert lockdown as the other windows.
  applyWindowLockdown(win)

  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void win.loadURL(`${devUrl}/overlay.html`)
  } else {
    void win.loadFile(join(__dirname, '../renderer/overlay.html'))
  }

  return win
}

/**
 * The bounding box that encloses EVERY display (the whole virtual desktop), in
 * the shared coordinate space Electron uses for window placement. This lets the
 * decorative overlay frame all monitors at once. Degrades to the primary
 * display's bounds if the display list is somehow empty.
 */
function virtualScreenBounds(): { x: number; y: number; width: number; height: number } {
  const displays = screen.getAllDisplays()
  if (displays.length === 0) return screen.getPrimaryDisplay().bounds
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const d of displays) {
    const b = d.bounds
    minX = Math.min(minX, b.x)
    minY = Math.min(minY, b.y)
    maxX = Math.max(maxX, b.x + b.width)
    maxY = Math.max(maxY, b.y + b.height)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}
