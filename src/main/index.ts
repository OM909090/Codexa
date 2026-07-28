// Side-effect import FIRST: installs the process.emitWarning override before any
// dependency loads, so the unactionable punycode deprecation is filtered out.
import './core/processWarnings'
import { app, BrowserWindow, ipcMain, session } from 'electron'
import { createLogger } from '@shared/logger'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { initFileLogging, disposeFileLogging } from './core/fileLogger'
import { installCorrelation } from './core/correlation'
import { configureTrustedSenderEntries } from './security/IpcSenderGuard'
import { createBackend, type BackendContext } from './backend/createBackend'
import { reportError } from './core/ErrorReporter'

// Persist all logs to ~/.config/codexa/logs/codexa.log before anything else, so
// boot + voice + MCP lines are captured on disk (not just the console).
const logFile = initFileLogging()

// Stamp every structured log line with the turn/workspace/sub-agent it belongs
// to. Installed before the backend so even boot-time lines are attributable.
installCorrelation()

const log = createLogger('main')
if (logFile) log.info('file logging →', logFile)

// Global crash backstop (fail-loud spine): a top-level uncaught error or
// unhandled rejection used to be logged ONLY — invisible to the user. Route it
// through the unified error contract so it surfaces as a toast once the backend
// (and its bus) is up. `reportUncaught` is a hoisted declaration referenced by
// the handlers below; `ctx` is resolved at call time (null until boot), and the
// report is fully guarded so a crash handler can never throw.
function reportUncaught(code: string, err: unknown): void {
  const bus = ctx?.bus
  if (!bus) return
  try {
    reportError(bus, {
      code,
      source: 'process',
      severity: 'error',
      userMessage: 'An unexpected internal error occurred. Some work may not have completed.',
      error: err,
      recoverable: false
    })
  } catch (err) {
    // SILENT-OK (Wave 2.4): a crash handler must never throw. This IS the
    // reporting path, reached from `uncaughtException`/`unhandledRejection`, so
    // there is nothing left to report through and a throw here would replace the
    // original crash with a less useful one.
    void err
  }
}
process.on('uncaughtException', (err) => {
  log.error('uncaughtException:', err)
  reportUncaught('process.uncaught_exception', err)
})
process.on('unhandledRejection', (reason) => {
  log.error('unhandledRejection:', reason)
  reportUncaught('process.unhandled_rejection', reason)
})

app.setName('Codexa')

// Pin the EXACT packaged renderer entry URLs so the IPC sender-trust gate can
// reject any other local file (a suffix check alone would trust
// file:///tmp/evil/renderer/index.html). Prod only; dev uses the origin check.
if (!process.env.ELECTRON_RENDERER_URL) {
  configureTrustedSenderEntries([
    pathToFileURL(join(__dirname, '../renderer/index.html')).href,
    pathToFileURL(join(__dirname, '../renderer/island.html')).href
  ])
}

// Spoken replies (KittenTTS clips) are played by an <audio> element in the
// always-on-top island window, which is shown with showInactive() and never
// receives a user gesture. Chromium's default autoplay policy therefore blocks
// HTMLAudioElement.play() there, so replies were synthesized but SILENT (the
// island still shows "speaking"). Allow autoplay without a gesture — the only
// audio this app ever plays is our own local TTS. Must be set before app-ready.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

// Enforce a single running instance. Two instances would share the WhatsApp
// auth session (and the SQLite DB, and the mic), so they'd endlessly kick each
// other off — showing up as WhatsApp flapping connecting↔connected with no
// inbound messages. A second launch just focuses the existing window.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  log.warn('another Codexa instance is already running — exiting this one')
  app.quit()
}

let ctx: BackendContext | null = null
let booting: Promise<void> | null = null

async function boot(): Promise<void> {
  if (ctx) return
  if (booting) return booting
  booting = (async () => {
    try {
      ctx = await createBackend()
      // Closing the MAIN window quits the WHOLE app so the backend and every
      // child process it spawned (voice/wake workers, MCP servers, PTYs,
      // WhatsApp) are torn down via `before-quit`. The always-on-top island
      // window is created at boot and would otherwise keep the process alive
      // after the main window closes (so `window-all-closed` never fires),
      // orphaning those workers — which then keep holding the microphone and
      // break the NEXT launch ("No such device"). Minimizing to the island and
      // desktop-control both use main.hide() (never close), so this fires ONLY
      // on a genuine user close, not on minimize.
      ctx.mainWindow.on('closed', () => {
        if (!quitting) app.quit()
      })
    } catch (err) {
      log.error('backend boot failed:', err)
      throw err
    } finally {
      booting = null
    }
  })()
  return booting
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return
  // Focus the existing window if a second instance tries to launch.
  app.on('second-instance', () => {
    const wins = BrowserWindow.getAllWindows()
    const main = wins.find((w) => !w.isDestroyed()) ?? null
    if (main) {
      if (main.isMinimized()) main.restore()
      main.show()
      main.focus()
    }
  })

  // The mic is used by the island (voice mode) and the main window (composer
  // push-to-talk). Allow media for our own app windows ONLY — never for
  // arbitrary pages the embedded agent browser navigates to (bugfix.md §2.12).
  // The old `startsWith('http://localhost')` matched any locally-served page,
  // so a site loaded in the agent browser could grab the mic. In dev we match
  // the EXACT renderer dev origin; in prod the app loads via loadFile, so we
  // match the island.html / index.html entry points.
  const rendererDevUrl = process.env.ELECTRON_RENDERER_URL
  const devOrigin = (() => {
    try {
      return rendererDevUrl ? new URL(rendererDevUrl).origin : null
    } catch {
      return null
    }
  })()
  const isAppWindow = (url?: string): boolean => {
    if (!url) return false
    // Production entry points (loaded from disk via loadFile).
    if (url.includes('island.html') || url.includes('index.html')) return true
    // Dev renderer served by electron-vite — match the exact origin, not any
    // localhost page.
    if (devOrigin) {
      try {
        return new URL(url).origin === devOrigin
      } catch {
        return false
      }
    }
    return false
  }
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    cb(permission === 'media' && isAppWindow(wc?.getURL()))
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission) =>
    permission === 'media' && isAppWindow(wc?.getURL())
  )

  // A boot failure must NOT leave an invisible process holding the
  // single-instance lock (the user could never relaunch — every new launch
  // would just silently focus a window that doesn't exist). Fail closed: log,
  // then app.exit(1) which releases the lock so a retry can start clean.
  void boot().catch((err) => {
    log.error('fatal boot failure — exiting so the instance lock is released:', err)
    app.exit(1)
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void boot().catch((err) => {
        log.error('fatal boot failure on activate:', err)
        app.exit(1)
      })
    }
  })
}).catch((err) => log.error('whenReady failed:', err))

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// POSIX signal teardown. Electron only runs `before-quit` for app.quit()/window
// close — a SIGINT (dev Ctrl-C) or SIGTERM (electron-vite restart, `pkill`, OS
// shutdown) would otherwise kill the parent WITHOUT teardown, orphaning the
// spawned voice/MCP/PTY child processes (the "voice server still running after
// close" bug). Route those signals through app.quit() so the bounded dispose
// path runs and every child is reaped. Workers also self-exit on stdin EOF as a
// backstop for SIGKILL (which cannot be trapped).
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(sig, () => {
    log.info(`received ${sig} — shutting down cleanly`)
    app.quit()
  })
}

let quitting = false
app.on('before-quit', (e) => {
  // Electron does not await async before-quit handlers, so the process can
  // exit before dispose() finishes — orphaning PTYs and leaving the DB in an
  // unclean state. Defer the quit, run teardown to completion, then hard-exit.
  if (quitting) return
  quitting = true
  e.preventDefault()
  ipcMain.removeAllListeners()
  void (async () => {
    if (ctx) {
      // Bound teardown so a single stuck disposer (a hung PTY, a socket that
      // won't close) can't wedge the app in a can't-quit state. Race dispose
      // against a 5s deadline, then hard-exit regardless.
      try {
        await Promise.race([
          ctx.container.dispose(),
          new Promise<void>((resolve) => setTimeout(resolve, 5_000))
        ])
      } catch (err) {
        // SILENT-OK (Wave 2.2): log-only ON PURPOSE. The app is exiting and the
        // renderer is already gone, so there is no surface left to report to; the
        // file log is the only place this can usefully land.
        log.error('dispose failed:', err)
      }
      ctx = null
    }
    // Guarantee the process actually exits: before-quit already called
    // preventDefault() + latched `quitting`, so if disposeFileLogging() throws
    // (e.g. a log write-stream EPIPE on final flush) and we didn't reach
    // app.exit, the app would hang with its window closed but process alive
    // (unquittable). try/finally makes the exit unconditional.
    try {
      await disposeFileLogging()
    } catch (err) {
      // SILENT-OK (Wave 2.2): log-only ON PURPOSE — and note the irony that the
      // sink being torn down here IS the log. Nothing downstream can observe
      // this; the `finally` below is what actually matters (the exit must happen
      // regardless).
      log.error('dispose file logging failed:', err)
    } finally {
      app.exit(0)
    }
  })()
})
