/**
 * Web-permission decisions for the app's own windows.
 *
 * The previous policy asked one question: `ALLOWED_PERMISSIONS.has(permission) &&
 * isAppWindow(wc.getURL())`. `webContents.getURL()` is the TOP-LEVEL document's
 * URL, so a permission request originating in a SUBFRAME was judged by its
 * parent's URL. This app renders untrusted-ish content in iframes on purpose —
 * the file/artifact viewer loads generated HTML/DOCX from `data:`/`blob:` URLs —
 * so "the top frame is our own index.html" was true for those frames too, and a
 * microphone request from one of them would have been granted.
 *
 * Electron hands both handlers the request DETAILS (`requestingUrl`,
 * `isMainFrame`, and for the check handler the requesting origin). This module
 * uses them, and fails closed on every ambiguity.
 *
 * Pure: no `electron` import, the trust predicate is injected. Unit-testable.
 */

/**
 * Permissions the app legitimately needs.
 *
 * The single source of truth (`windows/lockdown.ts` re-exports it). Anything not
 * listed — including any permission a future Chromium/Electron adds — is denied,
 * because the check is a membership test rather than a blocklist.
 */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'media', // Microphone for voice
  'clipboard-read', // Paste support
  'fullscreen' // Native <video controls> in chat / file viewer
])

/**
 * Permissions explicitly DENIED. Redundant with the allow-list above (which
 * already denies everything absent), retained as the documented statement of
 * capabilities this app has no legitimate use for.
 */
export const DENIED_PERMISSIONS: ReadonlySet<string> = new Set([
  'geolocation',
  'notifications',
  'midi',
  'midiSysex',
  'pointerLock',
  'openExternal',
  'serial',
  'hid',
  'usb',
  'bluetooth',
  'idle-detection',
  'clipboard-sanitized-write',
  'window-management',
  'local-fonts',
  'display-capture'
])

/** What a permission handler knows about one request. */
export interface PermissionDecisionInput {
  /** The requested permission name, as Electron reports it. */
  permission: string
  /** `webContents.getURL()` — the TOP-LEVEL document of the requesting window. */
  webContentsUrl?: string
  /** `details.requestingUrl` — the URL of the frame that actually asked. */
  requestingUrl?: string
  /** The requesting origin (check handler only; absent for requests). */
  requestingOrigin?: string
  /** `details.isMainFrame` — false for any subframe. */
  isMainFrame?: boolean
}

/**
 * Canonicalize for comparison: strip query + fragment. Duplicated from
 * `RendererEntryTrust` deliberately — this module must stay dependency-free so
 * it can be reasoned about (and tested) as a pure decision function.
 */
function canonical(raw: string): string | null {
  try {
    const url = new URL(raw)
    url.search = ''
    url.hash = ''
    return url.href
  } catch (err) {
    // Unparseable → no canonical form → the caller denies (fail-closed).
    void err
    return null
  }
}

/** Does `origin` match the origin implied by `url`? `file:` URLs yield "null". */
function originAgrees(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch (err) {
    // An unparseable requesting URL cannot agree with any origin → deny.
    void err
    return false
  }
}

/**
 * Decide one permission request/check. `isTrustedUrl` is the shared
 * renderer-entry predicate (`isTrustedSenderUrl` in production).
 *
 * Every gate below is a REJECTION; a grant requires all of them to pass:
 *   1. the permission is on the allow-list;
 *   2. the request comes from a TOP-LEVEL frame (never a viewer iframe);
 *   3. the hosting window's document is one of our renderer entries;
 *   4. the requesting frame's URL is one of our renderer entries;
 *   5. the requesting frame IS the hosting document (no cross-document grant);
 *   6. the reported origin agrees with the requesting URL, when provided.
 */
export function decideAppPermission(
  input: PermissionDecisionInput,
  isTrustedUrl: (url: string) => boolean
): boolean {
  if (!ALLOWED_PERMISSIONS.has(input.permission)) return false
  // Fail closed on an ABSENT isMainFrame too: Electron always provides it, so a
  // missing value means an unexpected shape, not a top-level request.
  if (input.isMainFrame !== true) return false

  const host = input.webContentsUrl ? canonical(input.webContentsUrl) : null
  if (host === null || !isTrustedUrl(host)) return false

  // `requestingUrl` is authoritative when present. Falling back to the window URL
  // keeps a handler that omits it from failing outright, but never WIDENS the
  // decision — the fallback value has already been trust-checked above.
  const requestedRaw = input.requestingUrl ?? input.webContentsUrl
  const requested = requestedRaw ? canonical(requestedRaw) : null
  if (requested === null || !isTrustedUrl(requested)) return false
  if (requested !== host) return false

  if (input.requestingOrigin !== undefined && !originAgrees(requestedRaw as string, input.requestingOrigin)) {
    return false
  }
  return true
}
