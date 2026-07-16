import { WebContentsView, session as electronSession, type BrowserWindow, type WebContents } from 'electron'
import { createLogger } from '@shared/logger'
import type { Rect, BrowserState } from '@shared/types'
import type { ClipInspect } from '@shared/ipc'
import type { IBrowserController, IEventBus } from '../contracts'
import { assertPublicHost } from '../security/SafeFetch'

const log = createLogger('browser')

/**
 * Dedicated session partition for the embedded agent browser. Isolating it from
 * the app's DEFAULT session means (a) the app-window CSP never applies to
 * arbitrary browsed pages, and (b) cookies/storage from browsed sites are kept
 * out of the privileged app session.
 */
const BROWSER_PARTITION = 'persist:codexa-agent-browser'

/**
 * An embedded, agent-controlled browser. A `WebContentsView` is layered over a
 * region of the main window that the renderer reserves (via `setBounds`). The
 * agent drives it through `sendInputEvent` (click/type/scroll at normalized
 * [0,1] coordinates) and reads it via `capturePage` / `executeJavaScript`, so
 * the same surface the user sees is the surface the agent operates.
 */
export class BrowserController implements IBrowserController {
  private view: WebContentsView | null = null
  private bounds: Rect = { x: 0, y: 0, width: 800, height: 600 }
  /**
   * True once the RENDERER has reserved and measured a region via `setBounds()`.
   * Gates `show(true)`: the native `WebContentsView` must never be revealed
   * before the renderer has positioned it — otherwise it flashes at the default
   * `{0,0,800,600}` with no surrounding chrome (the "naked floating box" the
   * agent appeared to launch). Hiding is always allowed. Set only by the public
   * `setBounds` (the IPC entry point the renderer calls), never by `attach`'s
   * own initial `view.setBounds`, so the seed bounds don't prematurely arm it.
   */
  private boundsReady = false
  /**
   * True once a `snapshot()` has tagged the page with numbered
   * `data-codexa-ref`s and not yet been invalidated by a navigation. Gates the
   * `browser:clickmap-stale` signal so it fires ONLY when there is an
   * outstanding click-map to go stale — never when no snapshot was taken, and
   * only once per snapshot (cleared on the first invalidating navigation, re-armed
   * by the next snapshot). Prevents spamming the agent on every navigation.
   */
  private clickmapOutstanding = false

  constructor(private readonly bus: IEventBus) {}

  /** Attach the view to the main window. Called once by the composition root. */
  attach(win: BrowserWindow): void {
    if (this.view) return
    // Deny ALL device permissions (mic/camera/geo/…) to browsed sites — the
    // embedded browser shows arbitrary, agent/attacker-influenced pages and has
    // no legitimate need for them.
    try {
      const ses = electronSession.fromPartition(BROWSER_PARTITION)
      ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
      ses.setPermissionCheckHandler(() => false)
    } catch (err) {
      log.warn('could not lock down browser partition permissions', err)
    }
    const view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Isolate browsed content from the app's default (CSP'd) session.
        partition: BROWSER_PARTITION
      }
    })
    this.view = view
    win.contentView.addChildView(view)
    view.setVisible(false)
    view.setBounds(this.bounds)

    this.bindLifecycle(view.webContents)
    log.info('embedded browser attached')
  }

  /**
   * Wire the browser's lifecycle listeners (navigation state refresh + the
   * scheme/popup firewall) onto a `webContents`. Extracted from {@link attach}
   * so the navigation → click-map-staleness behavior is unit-testable with a
   * fake `webContents` (the real `attach` needs a live Electron window). The
   * firewall handlers (`setWindowOpenHandler`/`will-navigate`/`will-redirect`)
   * are moved verbatim — their behavior is unchanged.
   */
  private bindLifecycle(wc: WebContents): void {
    const emit = (): void => this.emitState()
    // A committed navigation (full OR in-page) re-renders the DOM and
    // invalidates the numbered `data-codexa-ref` click-map from the last
    // snapshot(). Signal staleness (only when a map is outstanding) IN ADDITION
    // to the usual state refresh, so the agent re-snapshots before acting on a
    // now-stale ref. `page-title-updated`/`did-start-loading`/`did-stop-loading`
    // don't change element identity, so they only refresh state (unchanged).
    wc.on('did-navigate', () => {
      emit()
      this.signalClickmapStale('did-navigate')
    })
    wc.on('did-navigate-in-page', () => {
      emit()
      this.signalClickmapStale('did-navigate-in-page')
    })
    wc.on('page-title-updated', emit)
    wc.on('did-start-loading', emit)
    wc.on('did-stop-loading', emit)
    // Block popups → keep everything in the single embedded view. Only re-navigate
    // to a validated http(s) target, so a hostile page can't pivot the view to
    // file:// / chrome:// via window.open (see safeTarget).
    wc.setWindowOpenHandler(({ url }) => {
      const target = safeTarget(url)
      if (target) void this.navigate(target)
      else log.warn('blocked window.open to disallowed scheme', url)
      return { action: 'deny' }
    })
    // Defense-in-depth: block any in-page attempt to navigate to a non-http(s)
    // scheme (e.g. a link/redirect to file://), even if it never routes through
    // navigate(). loadURL is not a "will-navigate" event, so our own navigate()
    // is unaffected.
    wc.on('will-navigate', (event, url) => {
      if (!safeTarget(url)) {
        event.preventDefault()
        log.warn('blocked in-page navigation to disallowed scheme', url)
      }
    })
    // Re-validate SERVER redirects too (a public URL that 30x-redirects to
    // file://, an internal service, or a literal private IP). will-navigate
    // alone doesn't cover network-layer redirects during a load.
    wc.on('will-redirect', (event, url) => {
      if (!safeTarget(url)) {
        event.preventDefault()
        log.warn('blocked redirect to disallowed target', url)
      }
    })
  }

  /**
   * Navigate the embedded view. The URL is scheme-firewalled: only http/https
   * (and about:blank) are allowed, and only public hosts — file://, chrome://,
   * data:, and loopback/RFC1918/link-local hosts are rejected so neither the
   * agent nor a remote messaging sender can read local files or pivot to
   * internal services. Throws on a rejected URL so tool callers surface an error.
   */
  async navigate(url: string): Promise<void> {
    const target = safeTarget(url)
    if (!target) {
      throw new Error(
        `Blocked navigation to "${url}": only public http(s) URLs are allowed (file://, chrome://, data:, and internal/loopback hosts are refused).`
      )
    }
    // DNS-resolving firewall (in addition to the literal-string `safeTarget`
    // check above): a public hostname that resolves to a private/loopback/
    // metadata address defeats a string-only check (DNS rebinding). This is
    // the agent's primary entry point for driving the browser to a URL, so it
    // gets the same resolver used by SafeFetch for every other network tool.
    try {
      const u = new URL(target)
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        await assertPublicHost(u.hostname)
      }
    } catch (err) {
      throw new Error(`Blocked navigation to "${url}": ${err instanceof Error ? err.message : String(err)}`)
    }
    const wc = this.requireView().webContents
    // Bound the load and PROPAGATE real failures so the tool reports an error
    // instead of silently claiming success on a blank/stale page. A stalled
    // load would otherwise leave the tool call hanging forever.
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
      // ERR_ABORTED is benign — a redirect or a newer navigation superseded it.
      if (/ERR_ABORTED/i.test(msg)) return
      throw new Error(`Failed to load ${target}: ${msg}`)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  setBounds(rect: Rect): void {
    this.bounds = rect
    // The renderer has now reserved a region for the view — safe to reveal.
    this.boundsReady = true
    this.view?.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    })
  }

  show(visible: boolean): void {
    // Never reveal before the renderer has positioned the view (see
    // `boundsReady`): a backend `show(true)` from the browser tool / control
    // coordinator can race ahead of the React `BrowserView` mounting, and
    // showing at the default bounds produces a chrome-less box floating over
    // the app. The renderer calls `setBounds` then `show(true)` once mounted,
    // so the view only ever appears already-positioned inside its toolbar.
    if (visible && !this.boundsReady) return
    this.view?.setVisible(visible)
  }

  goBack(): void {
    const nav = this.requireView().webContents.navigationHistory
    if (nav.canGoBack()) nav.goBack()
  }

  goForward(): void {
    const nav = this.requireView().webContents.navigationHistory
    if (nav.canGoForward()) nav.goForward()
  }

  reload(): void {
    // Hard reload (bypass cache) so the agent/preview always sees the current
    // file on disk — avoids the "stale page" confusion during live edits.
    this.view?.webContents.reloadIgnoringCache()
  }

  async click(nx: number, ny: number): Promise<void> {
    const { x, y } = this.toViewPixels(nx, ny)
    const wc = this.requireView().webContents
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    this.bus.emit('browser:action', { kind: 'click', x: clamp01(nx), y: clamp01(ny) })
  }

  async type(text: string): Promise<void> {
    this.requireView().webContents.insertText(text)
    this.bus.emit('browser:action', { kind: 'type' })
  }

  async key(combo: string): Promise<void> {
    const wc = this.requireView().webContents
    const parts = combo.split('+')
    const key = parts[parts.length - 1] ?? ''
    const modifiers = parts.slice(0, -1).map((m) => m.toLowerCase()) as Array<
      'control' | 'shift' | 'alt' | 'meta' | 'cmd' | 'ctrl'
    >
    wc.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers })
    wc.sendInputEvent({ type: 'char', keyCode: key, modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers })
    this.bus.emit('browser:action', { kind: 'key' })
  }

  async scroll(nx: number, ny: number, dy: number): Promise<void> {
    const { x, y } = this.toViewPixels(nx, ny)
    this.bus.emit('browser:action', { kind: 'scroll', x: clamp01(nx), y: clamp01(ny), dir: dy >= 0 ? 1 : -1 })
    this.requireView().webContents.sendInputEvent({
      type: 'mouseWheel',
      x,
      y,
      deltaX: 0,
      deltaY: -dy,
      canScroll: true
    })
  }

  async screenshot(): Promise<string> {
    const image = await this.requireView().webContents.capturePage()
    const png = image.toPNG()
    // A blank/failed capture yields an empty (or near-empty) buffer — return ''
    // so callers can omit the image rather than send an invalid one.
    if (!png || png.length < 128) return ''
    return `data:image/png;base64,${png.toString('base64')}`
  }

  async extractText(): Promise<string> {
    try {
      const wc = this.requireView().webContents
      const text = (await wc.executeJavaScript('document.body ? document.body.innerText : ""')) as unknown
      return typeof text === 'string' ? text.slice(0, 50_000) : ''
    } catch {
      return ''
    }
  }

  /**
   * DevTools-grade inspection of the element at a normalized [0,1] viewport
   * point. Returns the CSS selector, xpath, computed styles, and outerHTML for
   * whatever is under that point — used by the visual clip tool to give the
   * agent precise context about the region the user framed.
   */
  async inspectAt(nx: number, ny: number): Promise<ClipInspect | null> {
    const wc = this.requireView().webContents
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
   * `data-codexa-ref` and returns a numbered list (ref, tag/type, text, href),
   * so the agent can act by ref instead of guessing pixel coordinates — this is
   * how precise control works on models without vision.
   */
  async snapshot(): Promise<string> {
    const wc = this.requireView().webContents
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
    // A numbered `data-codexa-ref` click-map is now outstanding: arm the
    // staleness signal so the next invalidating navigation warns the agent to
    // re-snapshot before acting on a ref. Additive tracking only — the returned
    // click-map (and the injected refs clickRef/fillRef act on) are unchanged.
    this.clickmapOutstanding = true
    return text || '(no interactive elements found)'
  }

  async clickRef(ref: number): Promise<boolean> {
    const wc = this.requireView().webContents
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

  async fillRef(ref: number, text: string): Promise<boolean> {
    const wc = this.requireView().webContents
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

  state(): BrowserState {
    const wc = this.view?.webContents
    if (!wc) return { url: '', title: '', canGoBack: false, canGoForward: false, loading: false }
    return {
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading()
    }
  }

  private emitState(): void {
    this.bus.emit('browser:state', this.state())
  }

  /**
   * Emit `browser:clickmap-stale` over the bus IFF a snapshot() ref map is
   * outstanding, then clear the flag so a single navigation signals exactly
   * once (re-armed by the next snapshot). No-op when no snapshot was taken —
   * so we never spam the agent on ordinary navigations with no click-map in
   * play. Routes over the existing spine (RendererFanout → IPC → renderer
   * consumer); introduces no parallel mechanism (Requirement 3.3 / Property 24).
   */
  private signalClickmapStale(reason: string): void {
    if (!this.clickmapOutstanding) return
    this.clickmapOutstanding = false
    this.bus.emit('browser:clickmap-stale', reason)
  }

  private toViewPixels(nx: number, ny: number): { x: number; y: number } {
    return {
      x: Math.round(clamp01(nx) * this.bounds.width),
      y: Math.round(clamp01(ny) * this.bounds.height)
    }
  }

  private requireView(): WebContentsView {
    if (!this.view) throw new Error('BrowserController: view not attached')
    return this.view
  }
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0))
}

/**
 * Scheme + host firewall for the embedded browser. Returns the normalized URL
 * string to load, or null if it must be refused. Only http/https (plus
 * about:blank) are permitted, and only public hosts — this blocks local-file
 * disclosure (file://), internal-page access (chrome://, devtools://), inline
 * payloads (data:/javascript:), and SSRF to loopback/link-local/private ranges.
 * A bare "example.com" (no scheme) is upgraded to https:// before validation.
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
  if (isPrivateHost(u.hostname)) return null
  return u.toString()
}

/**
 * True for hosts that must not be reachable through the agent-controlled
 * browser: loopback, link-local, private RFC1918 ranges, the cloud metadata
 * address, and *.local mDNS names. Best-effort literal-IP classification;
 * hostnames that resolve to private IPs are additionally the concern of
 * SafeFetch's resolver pinning for the fetch-based tools.
 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '0.0.0.0' || host.endsWith('.local')) return true
  // IPv6 loopback / link-local / unique-local.
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1) — strip the prefix and re-check.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host)
  if (mapped?.[1]) return isPrivateHost(mapped[1])
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    if (a === 127 || a === 10 || a === 0) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true // link-local + cloud metadata (169.254.169.254)
  }
  return false
}

