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

const log = createLogger('security:ipc-sender')

/** Renderer entry points shipped with the app (relative-path suffixes). Used
 *  as a FALLBACK only when the exact packaged entry hrefs haven't been pinned
 *  via {@link configureTrustedSenderEntries}. */
const APP_ENTRY_SUFFIXES: readonly string[] = ['/renderer/index.html', '/renderer/island.html']

/**
 * Exact packaged renderer entry file URLs, pinned at boot from the real app
 * directory. When set, the `file:` trust check requires an EXACT href match —
 * so a crafted local page like `file:///tmp/evil/renderer/index.html` (which
 * satisfies the suffix fallback) is rejected. Left null in unit tests (which
 * can't compute an app path), where the suffix fallback applies.
 */
let trustedFileHrefs: Set<string> | null = null

/** Pin the exact packaged entry file URLs (call once at boot, prod only). */
export function configureTrustedSenderEntries(hrefs: string[]): void {
  trustedFileHrefs = new Set(hrefs)
}

/** Maximum number of unique sender violations before escalating. */
const MAX_VIOLATION_LOG = 50
const recentViolations: { url: string; channel: string; timestamp: number }[] = []

function devOrigin(): string | null {
  const raw = process.env.ELECTRON_RENDERER_URL
  if (!raw) return null
  try {
    return new URL(raw).origin
  } catch (err) {
    // A malformed ELECTRON_RENDERER_URL means the dev-origin check can never
    // match, so every dev-server invoke would be rejected as untrusted. Say why.
    log.warn('ELECTRON_RENDERER_URL is not a valid URL; dev-origin IPC trust is disabled:', err)
    return null
  }
}

/** True when `url` is one of our own renderer entry points. */
export function isTrustedSenderUrl(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch (err) {
    // Unparseable sender URL → untrusted (fail-closed, correct). Bound so the
    // rejection reason is recoverable when debugging a blocked sender.
    void err
    return false
  }
  if (parsed.protocol === 'file:') {
    // Prefer an EXACT match against the pinned packaged entry hrefs; a suffix
    // check alone would trust ANY local file ending in the entry name.
    if (trustedFileHrefs) return trustedFileHrefs.has(parsed.href)
    return APP_ENTRY_SUFFIXES.some((s) => parsed.pathname.endsWith(s))
  }
  // Dev renderer served by electron-vite — exact origin match only.
  const origin = devOrigin()
  return origin !== null && parsed.origin === origin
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

/** Get recent violations (for security dashboard/audit). */
export function getRecentViolations(): readonly { url: string; channel: string; timestamp: number }[] {
  return recentViolations
}
