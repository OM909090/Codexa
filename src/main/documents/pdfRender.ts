import { BrowserWindow } from 'electron'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { applyWindowLockdown } from '../windows/lockdown'
import type { PdfRenderer } from './DocumentService'

const log = createLogger('pdf-render')

/**
 * Build a {@link PdfRenderer} backed by Chromium's own PDF engine
 * (`webContents.printToPDF`) in a hidden, script-DISABLED, sandboxed offscreen
 * window. This gives high-quality layout with zero font bundling, and — because
 * JavaScript is off and we load a local temp file (not a remote URL) — the agent
 * content can't execute or phone home while rendering.
 *
 * The window is always destroyed and the temp HTML always removed, even on
 * failure, so repeated PDF creation never leaks windows or files.
 */
export function createPdfRenderer(): PdfRenderer {
  return async (html: string): Promise<Buffer> => {
    const dir = await mkdtemp(join(tmpdir(), 'cdx-pdf-'))
    const htmlPath = join(dir, 'doc.html')
    const win = new BrowserWindow({
      show: false,
      width: 1024,
      height: 1400,
      webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    // This was the ONE BrowserWindow in the app without the navigation lockdown.
    // The HTML it renders is agent-authored (a `create_pdf` body), so it can carry
    // arbitrary `<a>`, `<iframe>` and `<img>` targets; `javascript: false` stops
    // scripts but NOT navigation or a window.open from markup. The lockdown blocks
    // off-origin navigation, refuses new-window requests, and rejects invalid
    // certificates — cheap, and it closes the gap uniformly.
    applyWindowLockdown(win)
    try {
      await writeFile(htmlPath, html, 'utf8')
      await win.loadFile(htmlPath)
      const pdf = await win.webContents.printToPDF({ printBackground: true, generateTaggedPDF: true })
      return pdf
    } catch (err) {
      log.warn('printToPDF failed', err)
      throw err instanceof Error ? err : new Error(String(err))
    } finally {
      if (!win.isDestroyed()) win.destroy()
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
