import { WebContentsView, session as electronSession, app, type Session, type BrowserWindow, type WebContents } from 'electron'
import { existsSync, mkdirSync } from 'node:fs'
import { join, extname, basename } from 'node:path'
import { swallow } from '@shared/swallow'
import { createLogger } from '@shared/logger'
import type { Rect, BrowserState, WorkspaceId } from '@shared/types'
import type { ClipInspect } from '@shared/ipc'
import type { IBrowserController, IEventBus } from '../contracts'
import { applySessionStealth, attachViewStealth, detachViewStealth, relaxPromptPermissions } from './stealth'
import { clickHumanly, delay, jitter, movePointer, scrollHumanly, typeHumanly, type Point } from './humanize'

const log = createLogger('browser')

/**
 * Session partition prefix for the embedded agent browser. Isolating it from the
 * app's DEFAULT session means (a) the app-window CSP never applies to arbitrary
 * browsed pages, and (b) cookies/storage from browsed sites are kept out of the
 * privileged app session.
 *
 * PER-PROFILE, not global. A single shared partition meant every logged-in
 * account shared one cookie jar / localStorage / IndexedDB — so two accounts on
 * the same platform were trivially linkable, which is exactly the signal
 * platforms cluster on when banning. `partitionFor()` derives one partition per
 * profile name so each identity is genuinely isolated.
 */
const PARTITION_PREFIX = 'persist:codexa-browser-'

/** Profile used when a workspace has not selected one explicitly. */
const DEFAULT_PROFILE = 'default'

/**
 * The partition name the embedded browser used BEFORE per-profile isolation
 * existed. The DEFAULT (unnamed) profile keeps using it, so the refactor to
 * `codexa-browser-<profile>` does NOT orphan the logins users already have in
 * this jar (that regression is exactly why accounts "disappeared" and every
 * platform showed sign-in again after an update). Explicitly-named profiles
 * still get their own isolated `codexa-browser-<name>` jar.
 */
const LEGACY_DEFAULT_PARTITION = 'persist:codexa-agent-browser'

/** Upper bound on waiting for the CDP stealth handshake before navigating. */
const STEALTH_READY_TIMEOUT_MS = 3_000

/**
 * Device permissions the embedded browser NEVER grants. The browser renders
 * arbitrary, agent- and attacker-influenced pages, so hardware and
 * screen-capture access stays closed regardless of profile.
 *
 * Kept as an explicit deny-list (rather than the previous blanket
 * `() => false`) so the low-risk informational permissions can be moved to their
 * natural "prompt" state via CDP — see `relaxPromptPermissions`. A hard 'denied'
 * on every permission is itself a fingerprint: real users sit at 'default'.
 */
const DENIED_PERMISSIONS: ReadonlySet<string> = new Set([
  'media',
  'mediaKeySystem',
  'geolocation',
  'midi',
  'midiSysex',
  'hid',
  'serial',
  'usb',
  'display-capture',
  'idle-detection',
  'speaker-selection',
  'pointerLock',
  'keyboardLock',
  'openExternal',
  'fileSystem'
])

/**
 * Sanitize a caller-supplied profile name into a safe partition suffix.
 * Runs of invalid characters COLLAPSE to a single dash (so "My Account #2" and
 * "My  Account  2" don't become distinct partitions purely through punctuation),
 * and the result is length-bounded and stripped of leading/trailing dashes.
 */
export function safeProfileName(raw: string | undefined): string {
  const cleaned = (raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned.slice(0, 48).replace(/-+$/, '') || DEFAULT_PROFILE
}

/** Seed bounds until the renderer measures the real region. */
const DEFAULT_BOUNDS: Rect = { x: 0, y: 0, width: 800, height: 600 }

/** The default workspace for legacy/unscoped calls (keeps every call site safe
 *  even if a caller forgets to thread its workspace). */
const DEFAULT_WS: WorkspaceId = 'assistant'

/**
 * An embedded, agent-controlled browser — now PER WORKSPACE. Each workspace
 * (assistant/code/telegram/whatsapp) gets its
 * OWN `WebContentsView`, lazily created, so a background agent in one workspace
 * drives its own independent page without touching another workspace's browser.
 *
 * Visibility is renderer-driven: only the workspace whose `BrowserView` is
 * mounted (the one the user is actually looking at) calls `setBounds`/`show`, so
 * only that view is ever revealed — a background workspace's browser stays
 * hidden until you switch to it. Browser events (`browser:state`/`action`/
 * `clickmap-stale`) are emitted ONLY for the currently-visible workspace, so the
 * mounted view never reflects another workspace's activity.
 */
export class BrowserController implements IBrowserController {
  private win: BrowserWindow | null = null
  /** Per-workspace native views, created lazily on first use. */
  private readonly views = new Map<WorkspaceId, WebContentsView>()
  /** Per-workspace reserved region (from the renderer's `setBounds`). */
  private readonly bounds = new Map<WorkspaceId, Rect>()
  /** Workspaces whose region the RENDERER has measured — gates `show(true)` so a
   *  view never flashes at the default bounds before it's positioned. */
  private readonly boundsReady = new Set<WorkspaceId>()
  /** Workspaces with an outstanding snapshot() click-map (per-workspace so a
   *  navigation in one never signals staleness for another). */
  private readonly clickmapOutstanding = new Set<WorkspaceId>()
  /**
   * The workspace whose browser is currently VISIBLE — set when the renderer's
   * mounted `BrowserView` shows it, cleared when it hides. Only this workspace's
   * browser events are emitted and only it is set visible, so a background
   * workspace's agent driving its own browser never bleeds over the view you're
   * looking at.
   */
  private visibleWorkspace: WorkspaceId | null = null
  /** Current profile per workspace — selects the session partition. */
  private readonly profiles = new Map<WorkspaceId, string>()
  /** Partitions already hardened (UA + permissions), so setup runs once each. */
  private readonly preparedPartitions = new Set<string>()
  /** The sanitized UA applied to browsed pages (set on first session prepare). */
  private stealthUserAgent = ''
  /** Pending CDP stealth handshake per workspace, awaited before first navigate. */
  private readonly stealthReady = new Map<WorkspaceId, Promise<boolean>>()
  /** Last known pointer position per workspace, so gestures chain from where the
   *  pointer actually is instead of teleporting from the origin every time. */
  private readonly pointer = new Map<WorkspaceId, Point>()

  constructor(private readonly bus: IEventBus) {}

  /** Attach to the main window. Sessions are hardened lazily per profile
   *  partition and views are created lazily per workspace (see {@link viewFor}). */
  attach(win: BrowserWindow): void {
    if (this.win) return
    this.win = win
    log.info('embedded browser attached (per-workspace views, per-profile partitions)')
  }

  /** The profile name currently active for a workspace. */
  profileFor(workspace: WorkspaceId = DEFAULT_WS): string {
    return this.profiles.get(workspace) ?? DEFAULT_PROFILE
  }

  /** Partition string backing a workspace's current profile. */
  private partitionFor(workspace: WorkspaceId): string {
    const profile = this.profileFor(workspace)
    // Default/unnamed profile → the historical shared jar (so existing logins
    // survive the per-profile refactor). Named profiles → isolated jars.
    if (profile === DEFAULT_PROFILE) return LEGACY_DEFAULT_PARTITION
    return `${PARTITION_PREFIX}${profile}`
  }

  /**
   * Commit every prepared profile session's cookie store to disk. Called on
   * shutdown: the app hard-exits via `app.exit()` (no graceful Chromium session
   * shutdown) and Chromium commits cookies LAZILY, so without an explicit flush
   * an account you signed into moments before quitting is lost on next launch.
   * Best-effort and bounded by the caller's dispose deadline.
   */
  async flushSessions(): Promise<void> {
    await Promise.allSettled(
      [...this.preparedPartitions].map((partition) =>
        electronSession
          .fromPartition(partition)
          .cookies.flushStore()
          .catch((err) => log.warn('cookie flush failed', partition, err))
      )
    )
  }

  /**
   * Switch a workspace to a different browser profile (separate cookie jar).
   * Destroys the current view so the next use is created against the new
   * partition — cookies cannot be reassigned on a live session. No-op when the
   * profile is already active.
   */
  setProfile(workspace: WorkspaceId = DEFAULT_WS, profile?: string): string {
    const next = safeProfileName(profile)
    if (this.profileFor(workspace) === next) return next
    this.destroyView(workspace)
    this.profiles.set(workspace, next)
    log.info(`browser profile for "${workspace}" → "${next}"`)
    return next
  }

  /** Tear down a workspace's view (used on profile switch). */
  private destroyView(workspace: WorkspaceId): void {
    const view = this.views.get(workspace)
    if (!view) return
    try {
      detachViewStealth(view.webContents)
      this.win?.contentView.removeChildView(view)
      view.webContents.close()
    } catch (err) {
      log.warn('could not destroy browser view', err)
    }
    this.views.delete(workspace)
    this.boundsReady.delete(workspace)
    this.clickmapOutstanding.delete(workspace)
    this.pointer.delete(workspace)
    this.stealthReady.delete(workspace)
    if (this.visibleWorkspace === workspace) this.visibleWorkspace = null
  }

  /**
   * Harden a profile's session once: apply the sanitized (de-Electron'd) UA and
   * install permission handlers that deny hardware/capture access while leaving
   * the informational permissions to the CDP "prompt" pass.
   */
  private prepareSession(partition: string): Session {
    const ses = electronSession.fromPartition(partition)
    if (this.preparedPartitions.has(partition)) return ses
    this.preparedPartitions.add(partition)
    try {
      const ua = applySessionStealth(ses)
      if (!this.stealthUserAgent) this.stealthUserAgent = ua
    } catch (err) {
      log.warn('could not apply browser UA stealth', err)
    }
    try {
      // Active requests: refuse anything on the hardware/capture deny-list.
      ses.setPermissionRequestHandler((_wc, permission, cb) => cb(!DENIED_PERMISSIONS.has(permission)))
      // Synchronous checks: same policy. Note Electron's handlers are boolean, so
      // a genuine "prompt" state is not expressible here — that is handled
      // best-effort over CDP in `relaxPromptPermissions`.
      ses.setPermissionCheckHandler((_wc, permission) => !DENIED_PERMISSIONS.has(permission))
    } catch (err) {
      log.warn('could not install browser permission handlers', err)
    }
    try {
      // Auto-save downloads straight to the OS Downloads folder instead of
      // prompting for a location every time (matches a normal browser). Calling
      // item.setSavePath() inside will-download suppresses the save dialog; if we
      // never set it, Electron shows the picker. setSavePath MUST run
      // synchronously here, so the unique-name resolution is synchronous too.
      ses.on('will-download', (_event, item) => {
        try {
          const dir = downloadsDir()
          mkdirSync(dir, { recursive: true })
          const target = uniqueDownloadPath(dir, item.getFilename())
          item.setSavePath(target)
          log.info('browser download auto-saving to Downloads', { to: target })
        } catch (err) {
          // Best-effort: on any failure fall back to Electron's default dialog.
          log.warn('could not set browser download path; using default dialog', err)
        }
      })
    } catch (err) {
      log.warn('could not install browser download handler', err)
    }
    return ses
  }

  /** Lazily create + wire the view for a workspace, attaching it to the window. */
  private viewFor(ws: WorkspaceId): WebContentsView {
    const existing = this.views.get(ws)
    if (existing) return existing
    if (!this.win) throw new Error('BrowserController: view not attached')
    // Harden the profile's session BEFORE the view exists, so the very first
    // request already carries the sanitized user-agent.
    const partition = this.partitionFor(ws)
    this.prepareSession(partition)
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Isolate browsed content from the app's default (CSP'd) session, and
        // isolate each profile from every other profile.
        partition
      }
    })
    this.views.set(ws, view)
    this.win.contentView.addChildView(view)
    view.setVisible(false)
    view.setBounds(this.bounds.get(ws) ?? DEFAULT_BOUNDS)
    this.bindLifecycle(ws, view.webContents)
    // CDP layer: UA-CH brands + the main-world `window.chrome` shim. Best-effort
    // — a failure here leaves the UA fix (the load-bearing one) fully in place.
    //
    // ORDER MATTERS TWICE, both verified the hard way:
    //   1. A freshly-created view has NO CDP target until it has loaded
    //      something, so `debugger.sendCommand` fails with "No target available".
    //      A local `about:blank` load materializes the renderer first.
    //   2. The promise is RETAINED so `navigate()` can await it — the init script
    //      must be registered before the first real document loads, or the page
    //      that matters most (usually a login page) is served unpatched.
    if (this.stealthUserAgent) {
      const wc = view.webContents
      const ua = this.stealthUserAgent
      this.stealthReady.set(
        ws,
        (async () => {
          try {
            await wc.loadURL('about:blank')
            return await attachViewStealth(wc, ua)
          } catch (err) {
            log.warn('CDP stealth attach failed', err)
            return false
          }
        })()
      )
    }
    return view
  }

  /**
   * Await the CDP stealth handshake for a workspace's view, if one is pending.
   * Bounded so a wedged debugger can never block navigation indefinitely — the
   * UA-level stealth is already applied at the session, so proceeding without
   * the CDP layer degrades gracefully rather than hanging the agent.
   */
  private async awaitStealth(ws: WorkspaceId): Promise<void> {
    const pending = this.stealthReady.get(ws)
    if (!pending) return
    await Promise.race([pending, new Promise((r) => setTimeout(r, STEALTH_READY_TIMEOUT_MS))])
  }

  /**
   * Wire a view's lifecycle listeners (navigation state refresh + the
   * scheme/popup firewall). Behavior is unchanged from the single-view version;
   * it is now bound per workspace so each view's events carry that workspace and
   * are gated to the visible one. The firewall handlers are moved verbatim.
   */
  private bindLifecycle(ws: WorkspaceId, wc: WebContents): void {
    const emit = (): void => this.emitState(ws)
    wc.on('did-navigate', (_e, url) => {
      emit()
      this.signalClickmapStale(ws, 'did-navigate')
      // A fresh origin needs its low-risk permissions moved off the hard 'denied'
      // state (which is itself a fingerprint). Per-origin, so it must re-run on
      // every navigation. Best-effort and never awaited on the event path.
      void relaxPromptPermissions(wc, originOf(url)).catch((err) =>
        log.debug('permission relax failed', err)
      )
      // The pointer's last position is meaningless on a new document.
      this.pointer.delete(ws)
    })
    wc.on('did-navigate-in-page', () => {
      emit()
      this.signalClickmapStale(ws, 'did-navigate-in-page')
    })
    wc.on('page-title-updated', emit)
    wc.on('did-start-loading', emit)
    wc.on('did-stop-loading', emit)
    wc.setWindowOpenHandler(({ url }) => {
      const target = safeTarget(url)
      if (target) void this.navigate(target, ws)
      else log.warn('blocked window.open to disallowed scheme', url)
      return { action: 'deny' }
    })
    wc.on('will-navigate', (event, url) => {
      if (!safeTarget(url)) {
        event.preventDefault()
        log.warn('blocked in-page navigation to disallowed scheme', url)
      }
    })
    wc.on('will-redirect', (event, url) => {
      if (!safeTarget(url)) {
        event.preventDefault()
        log.warn('blocked redirect to disallowed target', url)
      }
    })
  }

  /**
   * Navigate the workspace's embedded view. The URL is scheme-firewalled to
   * http/https (plus about:blank); file://, chrome://, data:, and javascript:
   * are refused. Local/LAN hosts are allowed (owner-driven browser); only the
   * cloud metadata endpoint stays blocked. Throws on a rejected URL.
   */
  async navigate(url: string, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    const target = safeTarget(url)
    if (!target) {
      throw new Error(
        `Blocked navigation to "${url}": only http(s) URLs are allowed (file://, chrome://, data:, and the cloud metadata endpoint are refused). Local/LAN dev servers like http://localhost:5174 are fine.`
      )
    }
    const wc = this.viewFor(workspace).webContents
    // The fingerprint patches must be registered BEFORE the document loads —
    // otherwise the first page (often the login page that matters most) is served
    // without them.
    await this.awaitStealth(workspace)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        wc.loadURL(target),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // A stop() that fails leaves the page still loading behind a turn that
            // has already been told navigation timed out.
            try {
              wc.stop()
            } catch (err) {
              swallow(err, 'browser.stop_failed', { workspace })
            }
            reject(new Error('navigation timed out'))
          }, 20_000)
        })
      ])
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/ERR_ABORTED/i.test(msg)) return
      throw new Error(`Failed to load ${target}: ${msg}`)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  setBounds(rect: Rect, workspace: WorkspaceId = DEFAULT_WS): void {
    this.bounds.set(workspace, rect)
    // The renderer has reserved a region for this workspace's view — safe to
    // reveal it, and it is the workspace the user is currently looking at.
    this.boundsReady.add(workspace)
    this.viewFor(workspace).setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    })
  }

  show(visible: boolean, workspace: WorkspaceId = DEFAULT_WS): void {
    if (visible) {
      // Never reveal before the renderer has positioned this workspace's view.
      if (!this.boundsReady.has(workspace)) return
      this.visibleWorkspace = workspace
      // Exactly one workspace browser is visible at a time — hide every other
      // view, then show this one. (Unmount already hides the old one; this is a
      // belt-and-braces guard so a background view can never linger on screen.)
      for (const [w, v] of this.views) {
        if (w !== workspace) v.setVisible(false)
      }
      this.viewFor(workspace).setVisible(true)
    } else {
      this.views.get(workspace)?.setVisible(false)
      if (this.visibleWorkspace === workspace) this.visibleWorkspace = null
    }
  }

  goBack(workspace: WorkspaceId = DEFAULT_WS): void {
    const nav = this.viewFor(workspace).webContents.navigationHistory
    if (nav.canGoBack()) nav.goBack()
  }

  goForward(workspace: WorkspaceId = DEFAULT_WS): void {
    const nav = this.viewFor(workspace).webContents.navigationHistory
    if (nav.canGoForward()) nav.goForward()
  }

  reload(workspace: WorkspaceId = DEFAULT_WS): void {
    this.views.get(workspace)?.webContents.reloadIgnoringCache()
  }

  /**
   * Click at normalized [0,1] coordinates — travelling there along a curved,
   * eased pointer path with a dwell before the press and a realistic hold.
   *
   * The previous implementation fired mouseDown+mouseUp at the target with no
   * preceding mousemove and zero hold, which is one of the strongest behavioural
   * automation signals there is.
   */
  async click(nx: number, ny: number, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    const to = this.toViewPixels(workspace, nx, ny)
    const wc = this.viewFor(workspace).webContents
    await clickHumanly(wc, this.pointerFor(workspace), to)
    this.pointer.set(workspace, to)
    this.emitAction(workspace, { kind: 'click', x: clamp01(nx), y: clamp01(ny) })
  }

  /**
   * Type `text` as a genuine keystroke sequence (keyDown → char → keyUp per
   * character, human-paced).
   *
   * This replaces `webContents.insertText()`, which committed the whole string
   * atomically and emitted NO key events — so page-level keystroke handlers
   * (React controlled inputs, form validators, autocomplete) never fired. That
   * was a functional break on real login forms, not merely a detection signal.
   */
  async type(text: string, workspace: WorkspaceId = DEFAULT_WS, opts: { signal?: AbortSignal } = {}): Promise<void> {
    const wc = this.viewFor(workspace).webContents
    // Pass the abort signal through so a cancel (or a tool timeout) stops the
    // per-keystroke loop cleanly instead of typing on in the background.
    await typeHumanly(wc, text, opts.signal ? { signal: opts.signal } : {})
    this.emitAction(workspace, { kind: 'type' })
  }

  /** Last known pointer position for a workspace, defaulting to viewport centre. */
  private pointerFor(workspace: WorkspaceId): Point {
    const known = this.pointer.get(workspace)
    if (known) return known
    const b = this.bounds.get(workspace) ?? DEFAULT_BOUNDS
    return { x: Math.round(b.width / 2), y: Math.round(b.height / 2) }
  }

  async key(combo: string, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    const wc = this.viewFor(workspace).webContents
    const parts = combo.split('+')
    const key = parts[parts.length - 1] ?? ''
    const modifiers = parts.slice(0, -1).map((m) => m.toLowerCase()) as Array<
      'control' | 'shift' | 'alt' | 'meta' | 'cmd' | 'ctrl'
    >
    wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers })
    // A `char` event for a MODIFIED combo would insert a stray character on top
    // of the shortcut (ctrl+a inserting "a"); only unmodified keys get one.
    if (modifiers.length === 0) wc.sendInputEvent({ type: 'char', keyCode: key, modifiers })
    // Hold the key for a plausible duration rather than releasing in the same tick.
    await delay(jitter(45, 120))
    wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers })
    this.emitAction(workspace, { kind: 'key' })
  }

  /**
   * Scroll at normalized coordinates, emitted as a burst of smaller wheel deltas
   * rather than one large jump — a single `deltaY: -1200` event has no human
   * analogue, whereas a real wheel produces a train of small deltas.
   */
  async scroll(nx: number, ny: number, dy: number, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    const at = this.toViewPixels(workspace, nx, ny)
    this.emitAction(workspace, { kind: 'scroll', x: clamp01(nx), y: clamp01(ny), dir: dy >= 0 ? 1 : -1 })
    const wc = this.viewFor(workspace).webContents
    // Move the pointer to the scroll location first: a wheel event at a position
    // the pointer never travelled to is inconsistent on its own.
    const from = this.pointerFor(workspace)
    if (from.x !== at.x || from.y !== at.y) {
      await movePointer(wc, from, at)
      this.pointer.set(workspace, at)
    }
    await scrollHumanly(wc, at, -dy)
  }

  async screenshot(workspace: WorkspaceId = DEFAULT_WS): Promise<string> {
    const image = await this.viewFor(workspace).webContents.capturePage()
    const png = image.toPNG()
    if (!png || png.length < 128) return ''
    return `data:image/png;base64,${png.toString('base64')}`
  }

  async extractText(workspace: WorkspaceId = DEFAULT_WS): Promise<string> {
    try {
      const wc = this.viewFor(workspace).webContents
      const text = (await wc.executeJavaScript('document.body ? document.body.innerText : ""')) as unknown
      return typeof text === 'string' ? text.slice(0, 50_000) : ''
    } catch {
      return ''
    }
  }

  /**
   * DevTools-grade inspection of the element at a normalized [0,1] viewport
   * point. Returns the CSS selector, xpath, computed styles, and outerHTML for
   * whatever is under that point — used by the visual clip tool.
   */
  async inspectAt(nx: number, ny: number, workspace: WorkspaceId = DEFAULT_WS): Promise<ClipInspect | null> {
    const wc = this.viewFor(workspace).webContents
    const cx = clamp01(nx)
    const cy = clamp01(ny)
    const js = `(() => {
      const el = document.elementFromPoint(Math.round(${cx} * window.innerWidth), Math.round(${cy} * window.innerHeight)) || document.body;
      if (!el) return null;
      function cssPath(node){
        if(!node || node.nodeType!==1) return '';
        if(node.id) return '#'+CSS.escape(node.id);
        const parts=[]; let n=node;
        while(n && n.nodeType===1 && parts.length<5){
          let s=n.tagName.toLowerCase();
          if(n.id){ s='#'+CSS.escape(n.id); parts.unshift(s); break; }
          const cls=(n.className&&typeof n.className==='string')?n.className.trim().split(/\\s+/).filter(Boolean).slice(0,2):[];
          if(cls.length) s+='.'+cls.map(c=>CSS.escape(c)).join('.');
          const p=n.parentElement;
          if(p){ const same=Array.from(p.children).filter(c=>c.tagName===n.tagName); if(same.length>1) s+=':nth-child('+(Array.from(p.children).indexOf(n)+1)+')'; }
          parts.unshift(s); n=n.parentElement;
        }
        return parts.join(' > ');
      }
      function xPath(node){ const parts=[]; let n=node; while(n && n.nodeType===1){ let i=1, sib=n.previousElementSibling; while(sib){ if(sib.tagName===n.tagName) i++; sib=sib.previousElementSibling; } parts.unshift(n.tagName.toLowerCase()+'['+i+']'); n=n.parentElement; } return '/'+parts.join('/'); }
      const cs=getComputedStyle(el);
      const pick=['background-color','color','border-radius','padding','margin','font-size','font-family','font-weight','display','width','height','border'];
      const styles={}; pick.forEach(p=>{ styles[p]=cs.getPropertyValue(p); });
      const selector=cssPath(el);
      let matchCount=1; try{ matchCount=document.querySelectorAll(selector).length; }catch(e){ matchCount=1; }
      const r=el.getBoundingClientRect();
      return JSON.stringify({
        selector: selector, xpath: xPath(el), tag: el.tagName.toLowerCase(),
        classList: Array.from(el.classList||[]), id: el.id||null,
        textPreview: (el.innerText||el.textContent||'').trim().replace(/\\s+/g,' ').slice(0,200),
        computedStyles: styles, matchCount: matchCount,
        html: (el.outerHTML||'').slice(0,4000),
        region: { pageX: Math.round(r.left+window.scrollX), pageY: Math.round(r.top+window.scrollY), viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, scrollY: Math.round(window.scrollY) }
      });
    })()`
    let raw: unknown
    try {
      raw = await wc.executeJavaScript(js, true)
    } catch (err) {
      log.warn('inspectAt failed', err)
      return null
    }
    if (typeof raw !== 'string') return null
    try {
      return { ...(JSON.parse(raw) as Omit<ClipInspect, 'url'>), url: wc.getURL() }
    } catch {
      return null
    }
  }

  /**
   * Vision-free DOM map. Tags every interactive element with a stable
   * `data-codexa-ref` and returns a numbered list, so the agent can act by ref
   * instead of guessing pixel coordinates.
   */
  async snapshot(workspace: WorkspaceId = DEFAULT_WS): Promise<string> {
    const wc = this.viewFor(workspace).webContents
    const js = `(() => {
      const sel = 'a,button,input,textarea,select,[role=button],[role=link],[role=tab],[onclick],[contenteditable=true]';
      const els = Array.from(document.querySelectorAll(sel));
      const out = [];
      let i = 0;
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (r.width <= 1 || r.height <= 1) continue;
        const style = getComputedStyle(el);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
        if (r.bottom < 0 || r.top > (window.innerHeight + 1200)) continue;
        el.setAttribute('data-codexa-ref', String(i));
        const tag = el.tagName.toLowerCase();
        const type = el.getAttribute('type') || '';
        let label = (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
        const href = el.getAttribute('href') || '';
        out.push('#' + i + ' <' + tag + (type ? ' ' + type : '') + '> ' + (label || '(no label)') + (href ? ' [' + href.slice(0, 60) + ']' : ''));
        i++;
        if (i >= 150) break;
      }
      return out.join('\\n');
    })()`
    const res = (await wc.executeJavaScript(js)) as unknown
    const text = typeof res === 'string' ? res : ''
    // A numbered ref click-map is now outstanding for THIS workspace: arm its
    // staleness signal so the next invalidating navigation warns the agent.
    this.clickmapOutstanding.add(workspace)
    return text || '(no interactive elements found)'
  }

  async clickRef(ref: number, workspace: WorkspaceId = DEFAULT_WS): Promise<boolean> {
    const wc = this.viewFor(workspace).webContents
    const js = `(() => {
      const el = document.querySelector('[data-codexa-ref="' + ${JSON.stringify(String(ref))} + '"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.focus && el.focus();
      el.click();
      return true;
    })()`
    return Boolean(await wc.executeJavaScript(js))
  }

  /**
   * Fill an input by snapshot ref using REAL keystrokes.
   *
   * The previous implementation drove the native `value` setter and dispatched
   * synthetic `input`/`change` events. That is the well-known React-compatible
   * shim — and also a well-known automation signature, producing a filled field
   * with zero keystroke history. Here JavaScript is used only to focus and clear
   * the element (both legitimate, unobservable operations); the text itself is
   * typed character by character through the real input pipeline, so the page
   * sees exactly what a human produces.
   */
  async fillRef(ref: number, text: string, workspace: WorkspaceId = DEFAULT_WS): Promise<boolean> {
    const wc = this.viewFor(workspace).webContents
    const focusJs = `(() => {
      const el = document.querySelector('[data-codexa-ref="' + ${JSON.stringify(String(ref))} + '"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      if (!('value' in el) && !el.isContentEditable) return false;
      el.focus && el.focus();
      // Select existing content so the first keystroke replaces it, mirroring
      // how a human clears a field (ctrl+a) rather than assigning '' directly.
      try {
        if ('select' in el && typeof el.select === 'function') el.select();
        else if (el.isContentEditable) {
          const r = document.createRange(); r.selectNodeContents(el);
          const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
        }
      } catch (e) { /* SILENT-OK: injected page script — selection is best-effort, no logger in the page */ }
      return true;
    })()`
    const focused = Boolean(await wc.executeJavaScript(focusJs))
    if (!focused) return false
    // Delete the selection, then type for real.
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Delete' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Delete' })
    await typeHumanly(wc, text)
    return true
  }

  state(workspace: WorkspaceId = DEFAULT_WS): BrowserState {
    const wc = this.views.get(workspace)?.webContents
    if (!wc) return { url: '', title: '', canGoBack: false, canGoForward: false, loading: false }
    return {
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading()
    }
  }

  /** Emit `browser:state` ONLY for the visible workspace, so the mounted
   *  BrowserView never reflects a background workspace's browser. */
  private emitState(ws: WorkspaceId): void {
    if (ws === this.visibleWorkspace) this.bus.emit('browser:state', this.state(ws))
  }

  /** Emit a live input action ONLY for the visible workspace (control glow). */
  private emitAction(ws: WorkspaceId, action: { kind: string; x?: number; y?: number; dir?: number }): void {
    if (ws === this.visibleWorkspace) this.bus.emit('browser:action', action)
  }

  /**
   * Emit `browser:clickmap-stale` IFF this workspace has an outstanding snapshot
   * ref map AND it is the visible workspace, then clear the flag (re-armed by
   * the next snapshot). No-op otherwise — so we never spam the agent.
   */
  private signalClickmapStale(ws: WorkspaceId, reason: string): void {
    if (!this.clickmapOutstanding.has(ws)) return
    this.clickmapOutstanding.delete(ws)
    if (ws === this.visibleWorkspace) this.bus.emit('browser:clickmap-stale', reason)
  }

  private toViewPixels(ws: WorkspaceId, nx: number, ny: number): { x: number; y: number } {
    const b = this.bounds.get(ws) ?? DEFAULT_BOUNDS
    return {
      x: Math.round(clamp01(nx) * b.width),
      y: Math.round(clamp01(ny) * b.height)
    }
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
}

/**
 * Where the embedded browser auto-saves downloads WITHOUT prompting — the OS
 * Downloads folder, exactly like a normal browser. Falls back to the temp dir
 * if the OS path is somehow unavailable, so a download never fails outright.
 */
function downloadsDir(): string {
  try {
    return app.getPath('downloads')
  } catch (err) {
    log.debug('downloads path unavailable; falling back to temp', err)
    return app.getPath('temp')
  }
}

/**
 * Resolve a non-colliding absolute path in `dir` for a suggested filename,
 * appending " (n)" before the extension the way Chrome does when a file already
 * exists. SYNCHRONOUS so it can run inside the `will-download` handler, where
 * `setSavePath` must be called synchronously.
 */
function uniqueDownloadPath(dir: string, name: string): string {
  const raw = (name ?? '').trim()
  // Strip any path separators a server-suggested name might carry, so the file
  // can only ever land inside the Downloads folder.
  const safe = basename(raw) || 'download'
  const ext = extname(safe)
  const stem = safe.slice(0, safe.length - ext.length) || 'download'
  let candidate = join(dir, safe)
  let n = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem} (${n})${ext}`)
    n++
  }
  return candidate
}

/** Origin (`scheme://host[:port]`) of a URL, or '' when unparseable. Used to
 *  scope the per-origin CDP permission relaxation. */
function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch (err) {
    log.debug('could not derive origin', url, err)
    return ''
  }
}

/**
 * Scheme + host firewall for the embedded browser. Returns the normalized URL
 * string to load, or null if it must be refused. Only http/https (plus
 * about:blank) are permitted. Local/LAN hosts ARE allowed; only the cloud
 * metadata endpoint is refused. A bare "example.com" is upgraded to https://.
 */
function safeTarget(raw: string): string | null {
  const input = (raw ?? '').trim()
  if (!input) return null
  if (input.toLowerCase() === 'about:blank') return 'about:blank'
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`
  let u: URL
  try {
    u = new URL(candidate)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (isBlockedHost(u.hostname)) return null
  return u.toString()
}

/**
 * The only hosts the embedded browser refuses: the cloud instance-metadata
 * endpoint (169.254.169.254 / [fd00:ec2::254]) — the classic SSRF prize.
 * Everything else (localhost, 127.*, RFC1918 LAN, *.local, public) is ALLOWED,
 * because the embedded browser is owner-only and the owner is looking at it.
 */
function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === '169.254.169.254' || host === 'fd00:ec2::254') return true
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host)
  if (mapped?.[1]) return isBlockedHost(mapped[1])
  return false
}
