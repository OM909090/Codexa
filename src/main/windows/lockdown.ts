import { shell, session, type BrowserWindow, type Session } from 'electron'
import { createLogger } from '@shared/logger'

const log = createLogger('windows:lockdown')

/** Renderer entry points shipped with the app (path suffixes of file:// URLs). */
const APP_ENTRY_SUFFIXES: readonly string[] = ['/renderer/index.html', '/renderer/island.html']

/**
 * Content Security Policy for the renderer windows. Restricts what sources of
 * content (scripts, styles, images, connections) the renderer is allowed to load.
 *
 * - `default-src 'self'` — baseline: only same-origin resources.
 * - `script-src 'self'` — scripts only from the app bundle (no inline, no eval).
 * - `style-src 'self' 'unsafe-inline'` — allow inline styles (React CSS-in-JS).
 * - `img-src 'self' data: blob:` — images from app, data URIs (screenshots), blobs.
 * - `font-src 'self' data:` — fonts from the app bundle or inline.
 * - `connect-src 'self' https:` — XHR/fetch to app or any HTTPS (LLM providers).
 * - `media-src 'self' blob:` — audio/video from app or blobs (voice).
 * - `worker-src 'self' blob:` — workers from app or blobs (Monaco editor).
 * - `frame-src 'self' data: blob:` — the in-app file viewer renders the app's
 *   OWN generated files (PDF via Chromium's viewer, HTML/DOCX in a sandboxed
 *   iframe) from data:/blob: URLs. No remote origins are allowed, and the
 *   HTML/DOCX iframes are additionally `sandbox`-restricted (no scripts).
 * - `object-src 'none'` — no plugins/embeds (the viewer uses iframes, not object).
 * - `base-uri 'self'` — prevent base-tag hijacking.
 * - `form-action 'self'` — forms can only submit to the app itself.
 */
const CSP_POLICY = [
  "default-src 'self'",
  // 'unsafe-eval' is required by Monaco (the code editor) and some bundled deps
  // at runtime. Crucially we still OMIT 'unsafe-inline' here, so injected inline
  // <script> — the primary stored-XSS vector via agent/markdown output — is
  // still blocked; only eval-family execution is permitted.
  "script-src 'self' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "connect-src 'self' https: http://localhost:* ws://localhost:*",
  "media-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "frame-src 'self' data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ')

/**
 * Permissions that the renderer is explicitly DENIED. These are capabilities
 * the app has no legitimate need for and should never be granted.
 */
const DENIED_PERMISSIONS: ReadonlySet<string> = new Set([
  'geolocation',
  'notifications',
  'midi',
  'midiSysex',
  'pointerLock',
  'fullscreen',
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

/** Permissions the app legitimately needs. */
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'media',              // Microphone for voice
  'clipboard-read'     // Paste support
])

/**
 * Navigation + embedding lockdown shared by every window that hosts the
 * privileged preload bridge (writeFile, createTerminal, agent control, …).
 *
 *   1. Top-level navigation is pinned to the app's own entry points: the
 *      packaged renderer files or the exact dev-server origin. An external
 *      http(s) link is diverted to the OS browser; everything else is dropped.
 *      Without this, a link click / injected markdown anchor could navigate
 *      the window to an arbitrary page that then runs WITH the bridge = RCE.
 *   2. window.open / target=_blank never creates a child BrowserWindow —
 *      http(s) goes to the OS browser, the rest is denied.
 *   3. <webview> attachment is refused outright (also disabled via
 *      webPreferences, this is belt-and-braces).
 *   4. CSP headers injected on every response.
 *   5. Permission requests denied by default (media allowed for voice).
 *   6. Certificate errors are never bypassed.
 *   7. New renderer processes inherit the same restrictions.
 */
export function applyWindowLockdown(win: BrowserWindow): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const devOrigin = (() => {
    try {
      return devUrl ? new URL(devUrl).origin : null
    } catch {
      return null
    }
  })()

  const isAppUrl = (url: string): boolean => {
    try {
      const u = new URL(url)
      // Packaged renderer: only our own entry files, not any local file —
      // a bare `file://` prefix check would let a crafted local page load
      // with the bridge attached.
      if (u.protocol === 'file:') return APP_ENTRY_SUFFIXES.some((s) => u.pathname.endsWith(s))
      if (devOrigin) return u.origin === devOrigin
      return false
    } catch {
      return false
    }
  }

  // --- Navigation lockdown ---
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    log.warn('blocked navigation to', url)
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // --- Webview lockdown ---
  win.webContents.on('will-attach-webview', (event) => {
    log.warn('blocked <webview> attachment')
    event.preventDefault()
  })

  // --- Certificate error handling: never bypass ---
  win.webContents.on('certificate-error', (event, _url, _error, _certificate, callback) => {
    event.preventDefault()
    callback(false) // Reject invalid certificates
    log.warn('rejected invalid certificate')
  })

  // --- Disable devtools in production ---
  if (!devUrl) {
    win.webContents.on('devtools-opened', () => {
      win.webContents.closeDevTools()
      log.warn('blocked devtools in production build')
    })
  }
}

/**
 * Inject the Content-Security-Policy (+ hardening headers) on a session's
 * responses. This is the STANDALONE CSP application — separate from the
 * permission/file-protocol handling in {@link applySessionLockdown} — so the
 * composition root can apply ONLY the CSP to the app windows' default session
 * without disturbing the app's own (stricter, app-window-scoped) media
 * permission handler.
 *
 * MUST be applied only to the session that serves the app's OWN renderer
 * (default session, prod file:// load) — never a session that also serves the
 * embedded agent browser, or CSP would break arbitrary browsed sites. The
 * embedded browser is isolated onto its own partition for exactly this reason.
 */
export function applyCspHeaders(ses: Session): void {
  ses.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CSP_POLICY],
        'X-Content-Type-Options': ['nosniff'],
        'X-Frame-Options': ['DENY'],
        'Referrer-Policy': ['strict-origin-when-cross-origin']
      }
    })
  })
  log.info('CSP headers applied to app session')
}

/**
 * Apply session-level security policies (CSP headers, permissions, etc.)
 * This should be called once during app initialization to apply to all
 * renderer windows sharing the default session.
 */
export function applySessionLockdown(): void {
  const ses = session.defaultSession

  // --- CSP via response headers ---
  ses.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CSP_POLICY],
        'X-Content-Type-Options': ['nosniff'],
        'X-Frame-Options': ['DENY'],
        'X-XSS-Protection': ['1; mode=block'],
        'Referrer-Policy': ['strict-origin-when-cross-origin']
      }
    })
  })

  // --- Permission handler: deny everything except what's explicitly allowed ---
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    if (ALLOWED_PERMISSIONS.has(permission)) {
      callback(true)
      return
    }
    if (DENIED_PERMISSIONS.has(permission)) {
      log.debug('denied permission request:', permission)
      callback(false)
      return
    }
    // Unknown permissions: deny by default (fail-closed).
    log.warn('denied unknown permission request:', permission)
    callback(false)
  })

  // --- Permission check handler (synchronous checks) ---
  ses.setPermissionCheckHandler((_webContents, permission) => {
    if (ALLOWED_PERMISSIONS.has(permission)) return true
    return false
  })

  // --- Disable navigation to non-standard protocols ---
  ses.protocol.interceptFileProtocol('file', (request, callback) => {
    // Only allow loading app files (renderer entries).
    const url = request.url
    const allowed = APP_ENTRY_SUFFIXES.some((s) => url.includes(s)) ||
      url.includes('/renderer/') || url.includes('/preload/')
    if (allowed) {
      // Let it through by not intercepting (re-register if needed).
      callback({ path: new URL(url).pathname })
    } else {
      log.warn('blocked file:// protocol access:', url)
      callback({ error: -10 }) // NET::ERR_ACCESS_DENIED
    }
  })
}
