// Side-effect import FIRST: installs the process.emitWarning override before any
// dependency loads, so the unactionable punycode deprecation is filtered out.
import './core/processWarnings'
import { app, BrowserWindow, dialog, ipcMain, session } from 'electron'
import { createLogger } from '@shared/logger'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { initFileLogging, disposeFileLogging } from './core/fileLogger'
import { installConsoleGuard, isLostConsoleError } from './core/consoleGuard'
import { installCorrelation } from './core/correlation'
import {
  configureTrustedSenderEntries,
  configureTrustedSenderMode,
  isTrustedSenderUrl
} from './security/IpcSenderGuard'
import { decideAppPermission } from './security/PermissionPolicy'
import { createBackend, type BackendContext } from './backend/createBackend'
import { reportError } from './core/ErrorReporter'
import { Container } from './di/Container'
import { ProcessLifecycleCoordinator } from './core/ProcessLifecycleCoordinator'

const log = createLogger('main')
// Before anything can log: a closed launching terminal must disable console
// output instead of turning every log line into an uncaughtException.
let lostConsoleLogged = false
installConsoleGuard({
  onConsoleLost: (err) => {
    lostConsoleLogged = true
    log.warn('console output is gone (terminal closed?) — logging to file only:', err)
  }
})
const processLifecycle = new ProcessLifecycleCoordinator({
  removeIpcListeners: () => ipcMain.removeAllListeners(),
  disposeFileLogging,
  exit: (code) => app.exit(code),
  logError: (message, error) => {
    if (error === undefined) log.error(message)
    else log.error(message, error)
  }
})

// Enforce a single running instance — FIRST, before any shared resource is
// touched. Two instances would share the WhatsApp auth session (and the SQLite
// DB, and the mic), so they'd endlessly kick each other off — showing up as
// WhatsApp flapping connecting↔connected with no inbound messages. A second
// launch just focuses the existing window.
//
// Ordered ahead of `initFileLogging()` deliberately: that call ROTATES the log
// file, and it used to run at module load, before this check. A second launch
// therefore rotated the running instance's live log out from under it and then
// exited — losing the log of the session the user actually cared about, at the
// exact moment they were most likely to be diagnosing something.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  // Console only: this process must not touch the log file it is about to leave
  // to the instance that owns it.
  log.warn('another Codexa instance is already running — exiting this one')
  app.quit()
}

// Persist all logs to ~/.config/codexa/logs/codexa.log, so boot + voice + MCP
// lines are captured on disk (not just the console). Only the instance that WON
// the lock gets here.
const logFile = gotSingleInstanceLock ? initFileLogging() : null

// Stamp every structured log line with the turn/workspace/sub-agent it belongs
// to. Installed before the backend so even boot-time lines are attributable.
installCorrelation()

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
  // A write to a dead terminal is not an app fault: the console guard has
  // already switched console output off, so record it once in the file and move
  // on. Toasting it, or logging it to the dead console again, is what used to
  // turn one closed terminal into thousands of crash reports.
  if (isLostConsoleError(err)) {
    if (!lostConsoleLogged) {
      lostConsoleLogged = true
      log.warn('console output is gone (terminal closed?) — logging to file only:', err)
    }
    return
  }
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
// file:///tmp/evil/renderer/index.html). Gate dev fallback strictly on
// `!app.isPackaged` so launching a packaged binary with ELECTRON_RENDERER_URL
// can never hijack sender verification.
configureTrustedSenderMode({ isPackaged: app.isPackaged })
if (app.isPackaged || !process.env.ELECTRON_RENDERER_URL) {
  // Exactly the two entries the app builds and loads. The overlay entry was
  // pinned here after its source and its HTML were deleted, which kept a live
  // trust grant for a document this app can no longer legitimately load — trust
  // must list what ships, and nothing else.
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

// NOTE: the single-instance lock is acquired at the TOP of this file, ahead of
// `initFileLogging()`, so a losing second launch cannot rotate the running
// instance's log before it exits.

let ctx: BackendContext | null = null
let booting: Promise<void> | null = null

async function boot(): Promise<void> {
  if (processLifecycle.isShuttingDown || ctx) return
  if (booting) return booting
  booting = (async () => {
    try {
      const container = new Container()
      if (!processLifecycle.setContainer(container)) {
        await container.dispose()
        return
      }
      const nextCtx = await createBackend(container)
      if (processLifecycle.isShuttingDown) return
      ctx = nextCtx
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
        if (!processLifecycle.isShuttingDown) app.quit()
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

/** Report an unrecoverable readiness/composition failure, then roll back every
 * resource adopted so far before deliberately releasing the process lock. */
async function fatalBoot(err: unknown, phase: string): Promise<void> {
  log.error(`fatal boot failure (${phase}) — exiting so the instance lock is released:`, err)
  try {
    dialog.showErrorBox(
      'Codexa could not start',
      `${err instanceof Error ? err.message : String(err)}\n\n` +
        `Phase: ${phase}\n` +
        (logFile ? `Details were written to:\n${logFile}` : 'No log file is available.')
    )
  } catch (dialogErr) {
    // Nothing left to surface it through; the log line above is the record.
    log.error('could not display the boot failure dialog:', dialogErr)
  }
  await processLifecycle.shutdown(1)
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
  // so a site loaded in the agent browser could grab the mic.
  //
  // THE trusted-entry predicate — the same one the IPC sender gate and the
  // top-level navigation lockdown use. It replaced a substring test
  // (`url.includes('index.html')`, which matched `https://attacker.tld/index.html`
  // and would have granted a browsed page the microphone).
  //
  // The separate dev-ORIGIN fallback that used to sit here is gone. It answered
  // "same origin as the dev server", which is broader than "is one of our two
  // renderer entries" — any path the dev server serves would have passed — and it
  // was redundant: `isTrustedSenderUrl` derives the exact dev entry pair from
  // ELECTRON_RENDERER_URL itself. Two predicates for one question is how the
  // navigation gate ended up still suffix-matching after the IPC gate was fixed.
  const isAppWindow = (url?: string): boolean => (url ? isTrustedSenderUrl(url) : false)
  // ALLOW-LIST, only for our OWN windows, and only for a TOP-LEVEL frame.
  //
  // The previous version decided from `wc.getURL()` alone — the top-level
  // document's URL. This app renders generated HTML/DOCX in sandboxed iframes
  // (the file/artifact viewer), so a permission request originating INSIDE one of
  // those frames was judged by its parent's URL and would have been granted.
  // `decideAppPermission` (security/PermissionPolicy) uses Electron's request
  // details — the requesting frame's URL, its origin, and whether it is the main
  // frame — and fails closed on every ambiguity, while keeping the same
  // ALLOWED_PERMISSIONS allow-list.
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) => {
    cb(
      decideAppPermission(
        {
          permission,
          webContentsUrl: wc?.getURL(),
          requestingUrl: details.requestingUrl,
          isMainFrame: details.isMainFrame
        },
        isAppWindow
      )
    )
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) =>
    decideAppPermission(
      {
        permission,
        webContentsUrl: wc?.getURL(),
        requestingUrl: details.requestingUrl,
        requestingOrigin,
        isMainFrame: details.isMainFrame
      },
      isAppWindow
    )
  )

  void boot().catch((err) => fatalBoot(err, 'startup'))

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void boot().catch((err) => fatalBoot(err, 'activate'))
    }
  })
}).catch((err) => fatalBoot(err, 'whenReady'))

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

app.on('before-quit', (e) => {
  processLifecycle.handleBeforeQuit(e)
})
