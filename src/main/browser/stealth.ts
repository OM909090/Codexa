import type { Session, WebContents } from 'electron'
import { swallow } from '@shared/swallow'
import { createLogger } from '@shared/logger'

const log = createLogger('browser:stealth')

/**
 * Bot-detection mitigation for the embedded agent browser.
 *
 * WHY THIS EXISTS: the embedded browser is a real, headful Chromium with a real
 * GPU/fonts/display and a persistent human-created login session — a genuinely
 * strong starting point. But Electron announces itself in three places that any
 * commodity detector checks, and all three were unmitigated:
 *
 *   1. `navigator.userAgent` ships a literal `Electron/<ver>` token — a single
 *      substring match flags the session.
 *   2. Chromium reports the FULL build version (`Chrome/148.0.7778.254`) whereas
 *      real Chrome has frozen the minor/build/patch to `0.0.0` since the UA
 *      reduction (`Chrome/148.0.0.0`). The unfrozen form is itself anomalous.
 *   3. UA-Client-Hints brands omit `"Google Chrome"` (Electron reports only
 *      `Chromium` + the `Not/A)Brand` GREASE entry), and `window.chrome` is an
 *      EMPTY object where real Chrome exposes `loadTimes`/`csi`/`app`.
 *
 * TWO TIERS, deliberately, so the critical fix has no fragile dependency:
 *
 *   • Tier A — {@link applySessionStealth}: `session.setUserAgent()`. Plain
 *     Electron API, cannot fail, fixes (1) and (2) for both the HTTP request
 *     header and `navigator.userAgent`. This is the single highest-value change.
 *   • Tier B — {@link attachViewStealth}: CDP (`webContents.debugger`) for the
 *     UA-CH metadata and a main-world init script, fixing (3). BEST-EFFORT: it
 *     is skipped when the debugger can't attach (e.g. DevTools already open) and
 *     the browser keeps working with Tier A only.
 *
 * WHY CDP AND NOT A PRELOAD: the views run `contextIsolation: true`, so a
 * preload executes in an ISOLATED world — patching `navigator`/`window` there is
 * invisible to page scripts. `Page.addScriptToEvaluateOnNewDocument` runs in the
 * page's MAIN world before any page script, which is the only placement that
 * actually works without weakening `contextIsolation`.
 *
 * NOTE ON `navigator.webdriver`: it is already `false` here (verified) and stays
 * false — attaching the DevTools protocol locally does NOT set it. That flag is
 * driven by the `--enable-automation` switch, which this app never passes.
 *
 * SCOPE / HONEST LIMITS: this closes the passive-fingerprint gap. It does NOT
 * defeat behavioural analysis (see the humanized input in BrowserController),
 * TLS/JA3 fingerprinting, IP reputation, or CAPTCHA challenges.
 */

/** Real Chrome freezes the UA's minor.build.patch to `0.0.0` (UA reduction). */
const FROZEN_VERSION_TAIL = '0.0.0'

/**
 * Strip the automation giveaways from an Electron user-agent string:
 *   • drop the `Electron/<version>` token entirely;
 *   • drop the injected app-name token (`codexa/0.0.0`) that Electron adds
 *     before `Chrome/…` when a product name is set;
 *   • freeze `Chrome/<major>.<minor>.<build>.<patch>` to `<major>.0.0.0` to match
 *     real Chrome's reduced UA.
 *
 * Pure + exported for tests. Returns the input unchanged when it carries no
 * recognizable Chrome token (so a caller-supplied custom UA is never mangled).
 */
export function sanitizeUserAgent(raw: string): string {
  if (!raw) return raw
  let ua = raw

  // Remove `Electron/<ver>` (and any stray double space it leaves behind).
  ua = ua.replace(/\s*Electron\/[\d.]+/gi, '')

  // Freeze the Chrome version tail to match real Chrome's reduced UA.
  ua = ua.replace(/Chrome\/(\d+)(?:\.[\d.]+)?/i, (_m, major) => `Chrome/${major}.${FROZEN_VERSION_TAIL}`)

  // Electron inserts `<productName>/<version>` immediately before `Chrome/…`.
  // Real Chrome has nothing between the `(KHTML, like Gecko)` group and
  // `Chrome/…`, so remove any such token pair.
  ua = ua.replace(/\(KHTML, like Gecko\)\s+(?:(?!Chrome\/)[^\s/]+\/[^\s]+\s+)+/i, '(KHTML, like Gecko) ')

  return ua.replace(/\s{2,}/g, ' ').trim()
}

/** Extract the Chrome major version from a UA, or '' when absent. */
export function chromeMajorFrom(ua: string): string {
  return /Chrome\/(\d+)/i.exec(ua)?.[1] ?? ''
}

/**
 * Build the UA-Client-Hints brand list real Chrome reports. Electron omits the
 * `"Google Chrome"` entry, which contradicts a UA claiming `Chrome/<major>`.
 * The `Not/A)Brand` GREASE entry is intentional and present in real Chrome too.
 */
export function chromeBrands(major: string): Array<{ brand: string; version: string }> {
  return [
    { brand: 'Not/A)Brand', version: '99' },
    { brand: 'Google Chrome', version: major },
    { brand: 'Chromium', version: major }
  ]
}

/**
 * Main-world init script. Restores the `window.chrome` surface real Chrome
 * exposes on every page. Deliberately CONSERVATIVE — only the three members a
 * detector actually probes are shimmed, because over-shimming invents NEW
 * inconsistencies (a `chrome.runtime` that exists but behaves wrongly is a
 * stronger signal than one that is simply absent, which is also true of real
 * Chrome without extensions).
 *
 * Everything is defined non-enumerable + configurable to match native shape,
 * and the whole thing is wrapped so a failure can never break page load.
 */
export const STEALTH_INIT_SCRIPT = `(() => {
  try {
    const w = window;
    if (!w.chrome || typeof w.chrome !== 'object') {
      Object.defineProperty(w, 'chrome', { value: {}, writable: true, enumerable: false, configurable: true });
    }
    const c = w.chrome;
    // ENUMERABLE on purpose: real Chrome's chrome.loadTimes/csi/app show up in
    // Object.keys(window.chrome), and "window.chrome exists but has zero own
    // keys" is itself a published headless-detection heuristic. Defining these
    // non-enumerably would leave that specific check still firing.
    const def = (obj, name, value) => {
      if (name in obj) return;
      Object.defineProperty(obj, name, { value, writable: true, enumerable: true, configurable: true });
    };
    // Timing shims. Real Chrome still exposes both (deprecated but present).
    const navStart = (w.performance && w.performance.timing && w.performance.timing.navigationStart) || Date.now();
    def(c, 'loadTimes', function loadTimes() {
      const t = (w.performance && w.performance.timing) || {};
      const toSec = (v) => (typeof v === 'number' && v > 0 ? v / 1000 : 0);
      return {
        requestTime: toSec(navStart),
        startLoadTime: toSec(navStart),
        commitLoadTime: toSec(t.responseStart),
        finishDocumentLoadTime: toSec(t.domContentLoadedEventEnd),
        finishLoadTime: toSec(t.loadEventEnd),
        firstPaintTime: toSec(t.domContentLoadedEventEnd),
        firstPaintAfterLoadTime: 0,
        navigationType: 'Other',
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
        npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false,
        connectionInfo: 'h2'
      };
    });
    def(c, 'csi', function csi() {
      return { startE: navStart, onloadT: navStart + 1, pageT: (w.performance && w.performance.now ? w.performance.now() : 1), tran: 15 };
    });
    def(c, 'app', {
      isInstalled: false,
      InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
      RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
      getDetails: function getDetails() { return null; },
      getIsInstalled: function getIsInstalled() { return false; }
    });
    // Make the shimmed functions stringify like native code — Function.prototype
    // .toString() on a shim is one of the cheapest tells there is.
    const nativeish = (fn, name) => {
      try {
        Object.defineProperty(fn, 'toString', {
          value: function toString() { return 'function ' + name + '() { [native code] }'; },
          writable: true, enumerable: false, configurable: true
        });
      } catch (e) { /* SILENT-OK: runs INSIDE the page, where no logger exists */ }
    };
    if (typeof c.loadTimes === 'function') nativeish(c.loadTimes, 'loadTimes');
    if (typeof c.csi === 'function') nativeish(c.csi, 'csi');
  } catch (e) { /* SILENT-OK: injected page script — never break page load for a fingerprint patch */ }
})();`

/**
 * Tier A — apply the sanitized user-agent to a session. Affects both the
 * outgoing `User-Agent` request header and in-page `navigator.userAgent`.
 * Returns the UA actually applied (for logging/tests).
 */
export function applySessionStealth(ses: Session): string {
  const clean = sanitizeUserAgent(ses.getUserAgent())
  ses.setUserAgent(clean)
  log.info('browser UA set to', clean)
  return clean
}

/**
 * Tier B — attach the CDP-side patches to ONE view's webContents:
 * UA-CH metadata (adds the missing `"Google Chrome"` brand) + the main-world
 * `window.chrome` init script.
 *
 * BEST-EFFORT by design. Every failure path logs and returns false, leaving the
 * view fully functional with Tier A's UA fix. Never throws.
 */
export function attachViewStealth(wc: WebContents, userAgent: string): Promise<boolean> {
  const major = chromeMajorFrom(userAgent)
  if (!major) {
    log.warn('no Chrome major version in UA; skipping CDP stealth')
    return Promise.resolve(false)
  }
  try {
    // Already attached (e.g. DevTools open) → skip rather than fight over it.
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
  } catch (err) {
    log.warn('debugger attach failed; UA-only stealth active', err)
    return Promise.resolve(false)
  }
  const send = (method: string, params?: Record<string, unknown>): Promise<unknown> =>
    wc.debugger.sendCommand(method, params ?? {}).catch((err: unknown) => {
      log.warn(`CDP ${method} failed`, err)
      return undefined
    })

  // AWAITABLE ON PURPOSE. An earlier draft fired this chain un-awaited, which
  // raced the first `loadURL`: the UA-CH override (early in the chain) landed but
  // `addScriptToEvaluateOnNewDocument` (last) did not, so the first document
  // loaded WITHOUT the window.chrome shim — verified empirically. Callers must
  // await this before navigating, which `BrowserController.navigate` now does.
  return (async () => {
    // `setUserAgentOverride` is the only way to set the UA-CH (`Sec-CH-UA*`)
    // metadata; `session.setUserAgent` alone leaves the brands untouched.
    await send('Network.enable')
    await send('Emulation.setUserAgentOverride', {
      userAgent,
      acceptLanguage: 'en-US,en;q=0.9',
      platform: 'Linux x86_64',
      userAgentMetadata: {
        brands: chromeBrands(major),
        fullVersionList: chromeBrands(major),
        fullVersion: `${major}.0.0.0`,
        platform: 'Linux',
        platformVersion: '6.8.0',
        architecture: 'x86',
        model: '',
        mobile: false,
        bitness: '64',
        wow64: false
      }
    })
    // Runs in the page's MAIN world before any page script, on every document
    // (including subsequent navigations) — which a preload under
    // contextIsolation cannot do.
    await send('Page.enable')
    const registered = await send('Page.addScriptToEvaluateOnNewDocument', { source: STEALTH_INIT_SCRIPT })
    // Report REAL success. `send()` swallows per-command errors so one failure
    // can't reject the chain, which previously let this return `true` even when
    // every command failed with "No target available" — a false success signal
    // that hid a broken attach. A successful registration returns an identifier.
    const ok = Boolean(registered && typeof registered === 'object' && 'identifier' in registered)
    if (ok) log.info('CDP stealth attached (UA-CH brands + window.chrome shim)')
    else log.warn('CDP stealth registration did not take effect; UA-only stealth active')
    return ok
  })()
}

/** Detach the debugger for a view, ignoring the not-attached case. */
export function detachViewStealth(wc: WebContents): void {
  try {
    if (wc.debugger.isAttached()) wc.debugger.detach()
  } catch (err) {
    // Not-attached is the normal case on a clean teardown.
    swallow(err, 'browser.debugger_detach_failed')
  }
}

/**
 * Permissions whose natural browser state is "prompt" (`Notification.permission
 * === 'default'`) for the overwhelming majority of real users.
 *
 * WHY THIS IS ITS OWN MECHANISM: Electron's permission handlers are BOOLEAN —
 * `setPermissionCheckHandler` can only answer granted/denied, so the tri-state
 * "prompt" is unreachable through them. Verified empirically:
 *
 *   • blanket deny on both handlers → `Notification.permission === 'denied'`
 *   • request handler only (no check handler) → `'granted'`, and
 *     `permissions.query({name:'geolocation'})` also reports `'granted'`
 *
 * Both are anomalous, and the second is worse (it tells a hostile page it holds
 * geolocation access). CDP `Browser.setPermission` is the only API that can set
 * the genuine "prompt" state, so it is applied here as a BEST-EFFORT pass on top
 * of the boolean handlers. If CDP is unavailable we stay at 'denied', which is a
 * fingerprint signal but never a privacy regression.
 */
const PROMPT_STATE_PERMISSIONS: readonly string[] = ['notifications', 'geolocation']

/**
 * Best-effort: move the low-risk permissions to the natural "prompt" state via
 * CDP so they stop reading as a hard 'denied'. Requires an already-attached
 * debugger (see {@link attachViewStealth}). Never throws.
 *
 * Access is still gated by BrowserController's permission REQUEST handler — this
 * only changes the reported *state*, not what a page can actually obtain.
 */
export async function relaxPromptPermissions(wc: WebContents, origin: string): Promise<void> {
  if (!/^https?:\/\//i.test(origin)) return
  try {
    if (!wc.debugger.isAttached()) return
  } catch (err) {
    log.debug('permission relax skipped; debugger unavailable', err)
    return
  }
  for (const name of PROMPT_STATE_PERMISSIONS) {
    try {
      await wc.debugger.sendCommand('Browser.setPermission', {
        origin,
        permission: { name },
        setting: 'prompt'
      })
    } catch (err) {
      // Expected on Electron builds that don't expose Browser.setPermission for
      // a given permission name. Counted rather than merely logged, so a build
      // where NONE of them work is visible as a number instead of silence.
      swallow(err, 'browser.set_permission_unavailable', { name })
    }
  }
}
