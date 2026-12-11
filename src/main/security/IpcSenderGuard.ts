/**
 * Trusted-sender gate for privileged IPC handlers.
 *
 * Every `ipcMain.handle` channel exposes main-process capability (filesystem,
 * terminals, agent control). The preload bridge is only attached to our own
 * windows, but defense-in-depth demands we verify — per call — that the
 * invoking frame is:
 *   1. Alive (senderFrame can be null for a destroyed/navigated-away frame).
 *   2. The MAIN frame of its WebContents (no iframe may drive the bridge,
 *      even if a future preload/subframe misconfiguration exposes it).
 *   3. Loaded from an app entry point: the packaged renderer files
 *      (…/renderer/index.html, …/renderer/island.html) or the exact dev-server
 *      origin (ELECTRON_RENDERER_URL) — never an arbitrary page.
 *   4. Not a destroyed or crashed WebContents.
 *   5. Not originating from a guest WebContents (webview tag).
 *
 * Hardening:
 *   - WebContents lifecycle validation (destroyed/crashed detection).
 *   - Guest WebContents rejection (blocks <webview> escalation).
 *   - Origin-based frame validation for additional cross-origin protection.
 *   - Caller fingerprinting for audit trail integration.
 *
 * Kept free of runtime `electron` imports (types only) so it is unit-testable
 * outside an Electron process.
 */
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import { createLogger } from '@shared/logger'
import { isExactTrustedRendererUrl, rendererEntryUrlsForDev } from './RendererEntryTrust'

const log = createLogger('security:ipc-sender')

/**
 * Exact packaged renderer entry file URLs, pinned at boot from the real app
 * directory (prod only; dev derives its pair from ELECTRON_RENDERER_URL).
 *
 * There is no suffix fallback any more. The old fallback matched any local file
 * whose path merely ENDED in an entry name, so `file:///tmp/evil/renderer/
 * index.html` was trusted whenever the pinning step had not run — which is every
 * unit test, and would be any packaged build where the pin failed. Trust now
 * requires an exact (query/fragment-insensitive) match against a configured
 * entry, and an empty configuration trusts nothing.
 *
 * `overlay.html` is GONE from this list: the overlay window's source and its HTML
 * entry were deleted, so pinning it kept a trust grant alive for a document the
 * app can no longer legitimately load.
 */
let trustedEntryUrls: readonly string[] = []

/**
 * Whether fallback to `ELECTRON_RENDERER_URL` is permitted when no packaged
 * entry URLs are pinned.
 *
 * Defaults to `false` (fail-closed): before boot initializes sender trust, or
 * in any packaged build (`app.isPackaged === true`), `ELECTRON_RENDERER_URL`
 * is NEVER consulted even if set in the process environment. Only an explicit
 * unpackaged dev boot (`configureTrustedSenderMode({ isPackaged: false })`)
 * may enable dev-server fallback.
 */
let allowDevFallback = false

/**
 * Configure whether the process is running as a packaged production build.
 * Must be called once at boot using Electron's immutable `app.isPackaged`.
 */
export function configureTrustedSenderMode(options: { isPackaged: boolean }): void {
  allowDevFallback = !options.isPackaged
}

/** Pin the exact packaged entry file URLs (call once at boot, prod only). */
export function configureTrustedSenderEntries(hrefs: string[]): void {
  trustedEntryUrls = [...hrefs]
}

/** Maximum number of unique sender violations before escalating. */
const MAX_VIOLATION_LOG = 50
const recentViolations: { url: string; channel: string; timestamp: number }[] = []

/**
 * The dev-server renderer entries, derived from ELECTRON_RENDERER_URL.
 *
 * Read per call rather than cached: the variable is set by electron-vite before
 * the main process starts, but tests (and a dev restart) change it, and a cached
 * value would then authorize the wrong origin.
 */
function devEntryUrls(): readonly string[] {
  if (!allowDevFallback) return []
  const raw = process.env.ELECTRON_RENDERER_URL
  if (!raw) return []
  const entries = rendererEntryUrlsForDev(raw)
  if (entries.length === 0) {
    // A malformed ELECTRON_RENDERER_URL means dev trust can never match, so every
    // dev-server invoke would be rejected as untrusted. Say why.
    log.warn(`ELECTRON_RENDERER_URL is not a valid URL ("${raw}"); dev IPC trust is disabled`)
  }
  return entries
}

/**
 * True when `url` is one of our own renderer entry points.
 *
 * ONE predicate, shared by the IPC sender gate (`assertTrustedIpcSender`), the
 * top-level navigation lockdown (`applyWindowLockdown`) and the permission
 * handlers. They used to each carry their own version of this rule and had
 * already drifted apart — the navigation gate was still suffix-matching, i.e.
 * still accepting `file:///tmp/evil/renderer/index.html`.
 */
export function isTrustedSenderUrl(url: string): boolean {
  const entries = trustedEntryUrls.length > 0 ? trustedEntryUrls : devEntryUrls()
  if (entries.length === 0) return false
  return isExactTrustedRendererUrl(url, entries)
}

/** The currently trusted renderer entry URLs (diagnostics / audit surface). */
export function trustedRendererEntries(): readonly string[] {
  return trustedEntryUrls.length > 0 ? trustedEntryUrls : devEntryUrls()
}

/**
 * Verify that a WebContents is in a valid state to make IPC calls.
 * Catches destroyed, crashed, or guest (webview) contexts.
 */
export function isValidWebContents(wc: WebContents): boolean {
  // Check if destroyed.
  if (wc.isDestroyed()) return false
  // Check if crashed.
  if (wc.isCrashed()) return false
  // Allowlist rather than blocklist: only top-level BrowserWindow contents
  // ('window') may drive privileged IPC. This rejects <webview> guests AND
  // 'browserView' — the embedded agent browser, which hosts arbitrary,
  // attacker-influenced web content and must never reach privileged channels.
  const type = wc.getType()
  if (type !== 'window') return false
  return true
}

/**
 * Generate a fingerprint for audit trail (non-sensitive identifier).
 */
export function senderFingerprint(e: IpcMainInvokeEvent): string {
  const wcId = e.sender.id
  const frameId = e.senderFrame?.routingId ?? -1
  const pid = e.senderFrame?.processId ?? -1
  return `wc=${wcId}:frame=${frameId}:pid=${pid}`
}

/**
 * Throw when an IPC invoke does not originate from a trusted app frame.
 * Called by the shared `handle()` wrapper in front of every channel.
 */
export function assertTrustedIpcSender(e: IpcMainInvokeEvent, channel: string): void {
  // --- WebContents integrity ---
  if (!isValidWebContents(e.sender)) {
    const fp = `wc=${e.sender.id}`
    log.warn('denied: invalid WebContents state', `channel=${channel}`, fp)
    throw new Error(`IPC denied on "${channel}": WebContents is destroyed, crashed, or is a guest`)
  }

  // --- Frame validation ---
  const frame = e.senderFrame
  if (!frame) {
    recordViolation('', channel)
    log.warn('denied: sender frame gone', `channel=${channel}`)
    throw new Error(`IPC denied on "${channel}": sender frame unavailable`)
  }

  if (frame !== e.sender.mainFrame) {
    recordViolation(frame.url, channel)
    log.warn('denied: subframe caller', `channel=${channel}`, frame.url)
    throw new Error(`IPC denied on "${channel}": subframes may not invoke privileged channels`)
  }

  if (!isTrustedSenderUrl(frame.url)) {
    recordViolation(frame.url, channel)
    log.warn('denied: untrusted sender url', `channel=${channel}`, frame.url)
    throw new Error(`IPC denied on "${channel}": untrusted sender`)
  }

  // --- Origin consistency check ---
  // Verify the frame's origin matches what we expect for the URL scheme.
  // This catches edge cases where navigation hasn't fully committed.
  const frameOrigin = frame.origin
  if (frameOrigin) {
    const expectedOrigin = getExpectedOrigin(frame.url)
    if (expectedOrigin && frameOrigin !== expectedOrigin) {
      recordViolation(frame.url, channel)
      log.warn(
        'denied: origin mismatch',
        `channel=${channel}`,
        `frame.origin=${frameOrigin}`,
        `expected=${expectedOrigin}`
      )
      throw new Error(`IPC denied on "${channel}": frame origin mismatch`)
    }
  }
}

/**
 * Get the expected origin for a given URL. Returns null if origin checking
 * doesn't apply (e.g. file:// URLs which have 'null' origin in some contexts).
 */
function getExpectedOrigin(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'file:') return null // file:// origins are inconsistent
    return parsed.origin
  } catch (err) {
    void err // unparseable → no origin to compare (fail-closed at the call site)
    return null
  }
}

/** Record a violation for monitoring/alerting purposes. */
function recordViolation(url: string, channel: string): void {
  if (recentViolations.length >= MAX_VIOLATION_LOG) {
    recentViolations.shift()
  }
  recentViolations.push({
    url: url.slice(0, 200),
    channel,
    timestamp: Date.now()
  })
}

/** Get recent violations (for security dashboard/audit). Returns a defensive copy. */
export function getRecentViolations(): readonly { url: string; channel: string; timestamp: number }[] {
  return recentViolations.map((entry) => ({ ...entry }))
}
