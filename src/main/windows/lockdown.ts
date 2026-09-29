import { shell, type BrowserWindow, type Session } from 'electron'
import { sanitizeHref } from '@shared/href'
import { createLogger } from '@shared/logger'
import { isTrustedSenderUrl } from '../security/IpcSenderGuard'

const log = createLogger('windows:lockdown')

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
 * The permission allow/deny reference lists now live in `security/PermissionPolicy`
 * alongside the decision function that consumes them, so the policy and the data
 * it reads cannot drift. They are re-exported here because this module is the
 * documented home of window/session lockdown and existing importers expect them.
 *
 * `PermissionPolicy` is kept free of any `electron` import so the decision can be
 * unit-tested directly; that is why the list moved rather than the function.
 */
export { ALLOWED_PERMISSIONS, DENIED_PERMISSIONS } from '../security/PermissionPolicy'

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

  // ONE trusted-entry predicate, shared with the IPC sender gate and the
  // permission handlers. This function used to carry its own copy that suffix-
  // matched `file:` paths and accepted the whole dev ORIGIN — so a crafted local
  // page whose path merely ended in `/renderer/index.html`, or any path served by
  // the dev server, passed the top-level navigation allow-list and would have
  // loaded WITH the privileged preload attached. The two copies had also drifted:
  // the IPC side was tightened to exact pinned entries and this one never was.
  const isAppUrl = (url: string): boolean => isTrustedSenderUrl(url)

  // --- Navigation lockdown ---
  // Both handoffs to the OS go through `sanitizeHref`, the SAME predicate the
  // renderer uses before rendering a link. The inline `/^https?:\/\//i` test was
  // correct about the scheme but not about the rest: it accepted embedded
  // credentials, control characters inside the scheme, and `http:/\evil.com`
  // spellings that a URL parser normalizes differently from a regex. One shared
  // gate means main and renderer cannot disagree about what is safe to open, and
  // `sanitizeHref` returns the string only when it is unambiguously http(s).
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    log.warn('blocked navigation to', url)
    const safe = sanitizeHref(url)
    if (safe && /^https?:/i.test(safe)) void shell.openExternal(safe)
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    const safe = sanitizeHref(url)
    if (safe && /^https?:/i.test(safe)) void shell.openExternal(safe)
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

/*
 * `applySessionLockdown` was REMOVED here after the security audit.
 *
 * It had zero call sites, and wiring it up would have been a net REGRESSION
 * rather than a fix:
 *
 *   ??? Its permission handlers call `session.defaultSession.setPermission*Handler`,
 *     which REPLACES (not augments) the handlers `src/main/index.ts` installs.
 *     Those are strictly tighter: they grant `media` only when the requesting
 *     webContents is one of our own trusted entry points. This function granted
 *     `media` to anything in the default session, unconditionally.
 *   ??? Its CSP block duplicated {@link applyCspHeaders}, which IS wired (see
 *     `createBackend`). Two `onHeadersReceived` subscribers on one session both
 *     fire and the last write wins ??? an ambiguity with no upside.
 *   ??? Its `interceptFileProtocol` allow-list matched on substrings
 *     (`url.includes('/renderer/')`), which is the same weak test the audit
 *     flagged elsewhere, and intercepting `file:` wholesale risks breaking the
 *     app's own preload/asset loads.
 *
 * The permission DECISION that actually runs is `decideAppPermission`
 * (`security/PermissionPolicy`), installed on the default session by `index.ts`
 * for the app windows; `BrowserController` keeps its own policy for the embedded
 * browser's partition. The allow/deny reference lists re-exported above are the
 * single list both are kept in sync with.
 */
