import { WebContentsView, session as electronSession, type BrowserWindow, type WebContents } from 'electron'
import { createLogger } from '@shared/logger'
import type { Rect, BrowserState, WorkspaceId } from '@shared/types'
import type { ClipInspect } from '@shared/ipc'
import type { IBrowserController, IEventBus } from '../contracts'

const log = createLogger('browser')

/**
 * Dedicated session partition for the embedded agent browser. Isolating it from
 * the app's DEFAULT session means (a) the app-window CSP never applies to
 * arbitrary browsed pages, and (b) cookies/storage from browsed sites are kept
 * out of the privileged app session.
 */
const BROWSER_PARTITION = 'persist:codexa-agent-browser'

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

  constructor(private readonly bus: IEventBus) {}

  /** Attach to the main window + lock down the shared browser partition once.
   *  Views themselves are created lazily per workspace (see {@link viewFor}). */
  attach(win: BrowserWindow): void {
    if (this.win) return
    this.win = win
    // Deny ALL device permissions (mic/camera/geo/…) to browsed sites — the
    // embedded browser shows arbitrary, agent/attacker-influenced pages and has
    // no legitimate need for them. Applied once to the shared partition.
    try {
      const ses = electronSession.fromPartition(BROWSER_PARTITION)
      ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
      ses.setPermissionCheckHandler(() => false)
    } catch (err) {
      log.warn('could not lock down browser partition permissions', err)
    }
    log.info('embedded browser attached (per-workspace views)')
  }

  /** Lazily create + wire the view for a workspace, attaching it to the window. */
  private viewFor(ws: WorkspaceId): WebContentsView {
    const existing = this.views.get(ws)
    if (existing) return existing
    if (!this.win) throw new Error('BrowserController: view not attached')
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Isolate browsed content from the app's default (CSP'd) session.
        partition: BROWSER_PARTITION
      }
    })
    this.views.set(ws, view)
    this.win.contentView.addChildView(view)
    view.setVisible(false)
    view.setBounds(this.bounds.get(ws) ?? DEFAULT_BOUNDS)
    this.bindLifecycle(ws, view.webContents)
    return view
  }

  /**
   * Wire a view's lifecycle listeners (navigation state refresh + the
   * scheme/popup firewall). Behavior is unchanged from the single-view version;
   * it is now bound per workspace so each view's events carry that workspace and
   * are gated to the visible one. The firewall handlers are moved verbatim.
   */
  private bindLifecycle(ws: WorkspaceId, wc: WebContents): void {
    const emit = (): void => this.emitState(ws)
    wc.on('did-navigate', () => {
      emit()
      this.signalClickmapStale(ws, 'did-navigate')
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
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        wc.loadURL(target),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            try { wc.stop() } catch { /* ignore */ }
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

  async click(nx: number, ny: number, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    const { x, y } = this.toViewPixels(workspace, nx, ny)
    const wc = this.viewFor(workspace).webContents
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    this.emitAction(workspace, { kind: 'click', x: clamp01(nx), y: clamp01(ny) })
  }

  async type(text: string, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    this.viewFor(workspace).webContents.insertText(text)
    this.emitAction(workspace, { kind: 'type' })
  }

  async key(combo: string, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    const wc = this.viewFor(workspace).webContents
    const parts = combo.split('+')
    const key = parts[parts.length - 1] ?? ''
    const modifiers = parts.slice(0, -1).map((m) => m.toLowerCase()) as Array<
      'control' | 'shift' | 'alt' | 'meta' | 'cmd' | 'ctrl'
    >
    wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers })
    wc.sendInputEvent({ type: 'char', keyCode: key, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers })
    this.emitAction(workspace, { kind: 'key' })
  }

  async scroll(nx: number, ny: number, dy: number, workspace: WorkspaceId = DEFAULT_WS): Promise<void> {
    const { x, y } = this.toViewPixels(workspace, nx, ny)
    this.emitAction(workspace, { kind: 'scroll', x: clamp01(nx), y: clamp01(ny), dir: dy >= 0 ? 1 : -1 })
    this.viewFor(workspace).webContents.sendInputEvent({
      type: 'mouseWheel',
      x,
      y,
      deltaX: 0,
      deltaY: -dy,
      canScroll: true
    })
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

  async fillRef(ref: number, text: string, workspace: WorkspaceId = DEFAULT_WS): Promise<boolean> {
    const wc = this.viewFor(workspace).webContents
    const js = `(() => {
      const el = document.querySelector('[data-codexa-ref="' + ${JSON.stringify(String(ref))} + '"]');
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.focus && el.focus();
      const v = ${JSON.stringify(text)};
      if ('value' in el) {
        const proto = Object.getPrototypeOf(el);
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, v); else el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        return false;
      }
      return true;
    })()`
    return Boolean(await wc.executeJavaScript(js))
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
