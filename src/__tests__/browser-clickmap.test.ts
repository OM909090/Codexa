/**
 * Domain H · §2.33 · Property 23 (Bug Condition) + preservation (Property 22/24 spirit).
 *
 * The embedded browser's `snapshot()` tags every interactive element with a
 * numbered `data-codexa-ref` and returns that click-map; `clickRef`/`fillRef`
 * act on those refs. When the page NAVIGATES (full load or in-page) the DOM
 * re-renders and that ref map goes STALE — but today nothing signals it, so the
 * agent can act on a stale ref and hit the wrong element / nothing (defect §2.33).
 *
 * ┌─ WHY THE BUG-CONDITION TEST FAILS TODAY (that failure is the SUCCESS case) ─┐
 * │ `BrowserController.bindLifecycle` wires `did-navigate`/`did-navigate-in-page`│
 * │ ONLY to `emitState()` (a `browser:state` refresh). No `browser:clickmap-    │
 * │ stale` is ever emitted, even when an outstanding snapshot() ref map has just │
 * │ been invalidated by a navigation. So the agent is never told to re-snapshot. │
 * │                                                                              │
 * │ The bug-condition tests assert the DESIRED behavior (Property 23): a         │
 * │ navigation AFTER a snapshot emits exactly one `browser:clickmap-stale`. They │
 * │ FAIL on the unfixed code (0 emitted). The task-9.3 fix makes them PASS. Do   │
 * │ NOT touch product code to make the RED go green before the fix step.         │
 * └──────────────────────────────────────────────────────────────────────────────┘
 *
 * Preservation: a fresh snapshot with NO intervening navigation must emit
 * nothing, and a navigation while NO ref map is outstanding must emit nothing
 * (don't spam). The existing `browser:state` refresh, the snapshot() click-map
 * contract, and the scheme firewall are unchanged — this is an ADDITIVE
 * staleness signal routed over the same bus spine (Property 24), never a change
 * to click-by-ref or navigation behavior.
 *
 * ── Why a fake `webContents` + a bind seam ──────────────────────────────────
 * The real `attach()` builds an Electron `WebContentsView` over a live
 * `BrowserWindow`, which cannot exist under the plain-node vitest runner. The
 * navigation → staleness logic is exercised by wiring the SAME `bindLifecycle`
 * the production `attach()` calls onto a fake `webContents`, then firing the
 * lifecycle events Electron would fire. `electron` is mocked to an empty module
 * so importing the controller never touches the native runtime.
 *
 * Validates: Requirements 2.33 · Properties 23
 */
import { describe, it, expect, vi } from 'vitest'
import type { WebContents } from 'electron'
import type { BrowserState } from '@shared/types'

// Neutralize the native Electron runtime import (WebContentsView/session are
// only used inside attach(), which this test never calls).
vi.mock('electron', () => ({}))

// Imported AFTER the mock is registered (vi.mock is hoisted).
const { BrowserController } = await import('../main/browser/BrowserController')
const { EventBus } = await import('../main/core/EventBus')

type Listener = (...args: unknown[]) => void
/** The window.open firewall handler shape `bindLifecycle` installs. */
type WindowOpenHandler = (details: { url: string }) => { action: string }

/**
 * A faithful stand-in for the subset of Electron's `WebContents` that
 * `bindLifecycle`, `snapshot()`, and `state()` touch. `fire()` re-plays a wired
 * lifecycle event exactly as Electron would.
 */
class FakeWebContents {
  private readonly handlers = new Map<string, Listener[]>()
  url = 'https://example.com/'
  title = 'Example'
  /** What snapshot()'s injected script "returns" (the numbered click-map). */
  snapshotText = '#0 <a> Home\n#1 <button submit> Submit'
  /** What inspectAt()'s injected script "returns" (a JSON string it will parse). */
  inspectJson: string = JSON.stringify({
    selector: 'a#home',
    xpath: '/html[1]/body[1]/a[1]',
    tag: 'a',
    classList: ['nav'],
    id: 'home',
    textPreview: 'Home',
    computedStyles: { color: 'rgb(0, 0, 0)' },
    html: '<a id="home" class="nav">Home</a>',
    matchCount: 1,
    region: { pageX: 10, pageY: 20, viewportWidth: 800, viewportHeight: 600, scrollY: 0 }
  })
  /** What clickRef()/fillRef()'s injected script "returns" (ref found → truthy). */
  refActionResult: unknown = true
  navigationHistory = { canGoBack: () => false, canGoForward: () => false }
  /**
   * Every synthesized input event, in order. `fillRef`/`type`/`click` now drive
   * the REAL input pipeline (keyDown → char → keyUp per character, arc'd pointer
   * motion) instead of `insertText`/instant clicks, so the fake records them and
   * tests can assert the page would observe genuine keystrokes.
   */
  readonly inputEvents: Array<Record<string, unknown>> = []
  destroyed = false

  sendInputEvent(event: Record<string, unknown>): void {
    this.inputEvents.push(event)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  /** Characters actually committed via `char` events, in order. */
  typedText(): string {
    return this.inputEvents
      .filter((e) => e.type === 'char' && typeof e.keyCode === 'string')
      .map((e) => e.keyCode as string)
      .join('')
  }
  /** The window.open firewall handler captured from bindLifecycle (below). */
  private windowOpenHandler: WindowOpenHandler | null = null

  on(event: string, listener: Listener): this {
    const list = this.handlers.get(event) ?? []
    list.push(listener)
    this.handlers.set(event, list)
    return this
  }

  setWindowOpenHandler(handler: WindowOpenHandler): void {
    this.windowOpenHandler = handler
  }

  /** Test helper: invoke the wired window.open firewall handler with a URL. */
  fireWindowOpen(url: string): { action: string } {
    if (!this.windowOpenHandler) throw new Error('no window-open handler bound')
    return this.windowOpenHandler({ url })
  }

  isLoading(): boolean {
    return false
  }

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  async executeJavaScript(code: string, _userGesture?: boolean): Promise<unknown> {
    // Route by a STABLE marker in the production script so ONE fake serves
    // snapshot() (the numbered click-map), clickRef/fillRef (a boolean), and
    // inspectAt (a JSON string). The markers are invariant to the 9.3 staleness
    // change, so matching them asserts those paths remain behaviorally UNCHANGED.
    if (code.includes('elementFromPoint')) return this.inspectJson
    if (code.includes('data-codexa-ref="')) return this.refActionResult
    return this.snapshotText
  }

  /** Test helper: fire a wired lifecycle event (as Electron's webContents does). */
  fire(event: string, ...args: unknown[]): void {
    for (const l of this.handlers.get(event) ?? []) l(...args)
  }
}

/** The private controller surface this test drives (the production bind seam). */
interface ControllerInternals {
  views: Map<string, { webContents: WebContents }>
  visibleWorkspace: string | null
  bindLifecycle(ws: string, wc: WebContents): void
}

/**
 * Build a per-workspace controller whose 'assistant' view is a fake webContents,
 * wired through the SAME `bindLifecycle` production uses. The workspace is marked
 * VISIBLE so its browser events actually emit (the controller now gates
 * `browser:state`/`clickmap-stale` to the visible workspace to prevent
 * cross-workspace bleed). Returns the bus-captured stale reasons + states.
 */
function harness() {
  const bus = new EventBus()
  const stale: string[] = []
  const states: BrowserState[] = []
  bus.on('browser:clickmap-stale', (r: unknown) => stale.push(r as string))
  bus.on('browser:state', (s: unknown) => states.push(s as BrowserState))

  const controller = new BrowserController(bus)
  const wc = new FakeWebContents()
  const internals = controller as unknown as ControllerInternals
  // Seed the per-workspace view directly (no real window) + mark it visible so
  // its lifecycle events emit; then wire the same lifecycle listeners.
  internals.views.set('assistant', { webContents: wc as unknown as WebContents })
  internals.visibleWorkspace = 'assistant'
  internals.bindLifecycle('assistant', wc as unknown as WebContents)

  return { controller, wc, stale, states }
}

// ── Property 23 · Bug Condition — a nav after a snapshot signals staleness ────
describe('browser click-map staleness (Property 23 — bug condition)', () => {
  it('emits browser:clickmap-stale when an in-page navigation invalidates an outstanding snapshot', async () => {
    const { controller, wc, stale } = harness()

    await controller.snapshot() // establishes an outstanding numbered ref map
    expect(stale).toHaveLength(0) // the snapshot itself must NOT signal

    wc.fire('did-navigate-in-page') // DOM re-renders → the ref map is now stale

    // DESIRED (fixed) behavior — Property 23. FAILS on unfixed code (0 emitted),
    // which only refreshes browser:state and never signals staleness.
    expect(stale).toHaveLength(1)
    expect(stale[0]).toBe('did-navigate-in-page')
  })

  it('emits browser:clickmap-stale when a full navigation invalidates an outstanding snapshot', async () => {
    const { controller, wc, stale } = harness()

    await controller.snapshot()
    wc.fire('did-navigate')

    expect(stale).toHaveLength(1)
    expect(stale[0]).toBe('did-navigate')
  })

  it('signals once per snapshot — a second navigation does NOT re-spam until a fresh snapshot', async () => {
    const { controller, wc, stale } = harness()

    await controller.snapshot()
    wc.fire('did-navigate-in-page')
    wc.fire('did-navigate') // still stale, but already signalled — no re-spam
    expect(stale).toHaveLength(1)

    await controller.snapshot() // a fresh ref map re-arms the signal
    wc.fire('did-navigate-in-page')
    expect(stale).toHaveLength(2)
  })
})

// ── Preservation — no false signals; existing browser:state + snapshot intact ─
describe('browser click-map staleness (preservation)', () => {
  it('does NOT signal when a fresh snapshot is taken with no intervening navigation', async () => {
    const { controller, stale } = harness()
    await controller.snapshot()
    await controller.snapshot()
    expect(stale).toHaveLength(0)
  })

  it('does NOT signal a navigation while no snapshot/ref map is outstanding (no spam)', () => {
    const { wc, stale } = harness()
    wc.fire('did-navigate')
    wc.fire('did-navigate-in-page')
    expect(stale).toHaveLength(0)
  })

  it('still refreshes browser:state on navigation (the staleness signal is additive, not a replacement)', async () => {
    const { controller, wc, stale, states } = harness()
    await controller.snapshot()
    wc.fire('did-navigate-in-page')
    // Both signals fire: the existing state refresh AND the new staleness event.
    expect(states.length).toBeGreaterThanOrEqual(1)
    expect(stale).toHaveLength(1)
  })

  it('snapshot() still returns the numbered click-map unchanged', async () => {
    const { controller } = harness()
    const map = await controller.snapshot()
    expect(map).toContain('#0')
    expect(map).toContain('#1')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Browser host/scheme firewall — relaxed for the owner-driven embedded browser.
//
// The embedded browser is visible and owner-only (assistant/code/telegram), so
// local + LAN targets (localhost, 127.*, RFC1918, *.local) are ALLOWED — opening
// the owner's own dev server is a core workflow, not SSRF. The firewall still
// refuses non-http(s) schemes (file/chrome/data/javascript) and the cloud
// instance-metadata endpoint. It is exercised through the SAME wired handlers
// `bindLifecycle` installs on the (fake) webContents — `will-navigate`,
// `will-redirect`, and the `setWindowOpenHandler` popup handler — which reach the
// pure `safeTarget`/`isBlockedHost` helpers transitively. `window.open`'s
// re-navigation to a validated target is captured by spying the public
// `navigate()` (the strict DNS-resolving check was removed with the relaxation).
// ─────────────────────────────────────────────────────────────────────────────

/** Seeded PRNG (mulberry32) — same seed ⇒ reproducible URL sampling. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A minimal Electron navigation `event` — records whether it was prevented. */
function fakeEvent(): { preventDefault: ReturnType<typeof vi.fn> } {
  return { preventDefault: vi.fn() }
}

/**
 * A controller whose active view is a fake webContents wired through the SAME
 * `bindLifecycle` production `attach()` uses. `navigate` is spied so a permitted
 * `window.open` records its validated re-navigation target WITHOUT a live
 * Electron view or any network/DNS access.
 */
function firewallHarness() {
  const bus = new EventBus()
  const controller = new BrowserController(bus)
  const wc = new FakeWebContents()
  const internals = controller as unknown as ControllerInternals
  internals.views.set('assistant', { webContents: wc as unknown as WebContents })
  const navigateSpy = vi.spyOn(controller, 'navigate').mockResolvedValue(undefined)
  internals.bindLifecycle('assistant', wc as unknown as WebContents)
  return { controller, wc, navigateSpy }
}

/** http(s) targets the firewall MUST allow (canonical: safeTarget(u) === u). The
 *  embedded browser is owner-driven and visible, so local + LAN dev servers are
 *  allowed alongside public hosts — opening the owner's own dev server is a core
 *  workflow, not SSRF. Only the cloud metadata endpoint and non-http(s) schemes
 *  are refused (see BLOCKED_URLS). */
const ALLOWED_URLS: string[] = [
  'https://example.com/',
  'http://example.org/',
  'https://github.com/user/repo',
  'https://sub.domain.co.uk/path?q=1',
  'https://api.openai.com/v1/models',
  'http://93.184.216.34/', // a PUBLIC numeric IP
  // Local + LAN targets — now allowed (owner's own machine / network).
  'http://127.0.0.1/',
  'http://localhost:3000/',
  'http://[::1]/',
  'http://10.0.0.5/',
  'http://172.20.1.1/',
  'http://192.168.1.10/',
  'http://printer.local/'
]

/** Disallowed targets the firewall MUST still block: non-http(s) schemes and the
 *  cloud instance-metadata endpoint (the one host that stays refused). */
const BLOCKED_URLS: Array<{ label: string; url: string }> = [
  { label: 'file://', url: 'file:///etc/passwd' },
  { label: 'chrome://', url: 'chrome://settings' },
  { label: 'data:', url: 'data:text/html,<h1>x</h1>' },
  { label: 'javascript:', url: 'javascript:alert(1)' },
  { label: 'about: (non-blank)', url: 'about:config' },
  { label: 'cloud metadata 169.254.169.254', url: 'http://169.254.169.254/' }
]

/** A public http(s) URL is permitted by all three handlers; window.open re-navigates. */
function assertFirewallAllows(url: string, expectedTarget: string): void {
  const { wc, navigateSpy } = firewallHarness()

  const navEv = fakeEvent()
  wc.fire('will-navigate', navEv, url)
  expect(navEv.preventDefault).not.toHaveBeenCalled()

  const redirEv = fakeEvent()
  wc.fire('will-redirect', redirEv, url)
  expect(redirEv.preventDefault).not.toHaveBeenCalled()

  // The popup is always denied (single embedded view) but the view is
  // re-navigated to the VALIDATED target.
  const response = wc.fireWindowOpen(url)
  expect(response).toEqual({ action: 'deny' })
  expect(navigateSpy).toHaveBeenCalledTimes(1)
  // window.open re-navigation is now scoped to the view's workspace.
  expect(navigateSpy).toHaveBeenCalledWith(expectedTarget, 'assistant')
}

/** A disallowed target is refused by all three handlers; window.open never navigates. */
function assertFirewallBlocks(url: string): void {
  const { wc, navigateSpy } = firewallHarness()

  const navEv = fakeEvent()
  wc.fire('will-navigate', navEv, url)
  expect(navEv.preventDefault).toHaveBeenCalledTimes(1)

  const redirEv = fakeEvent()
  wc.fire('will-redirect', redirEv, url)
  expect(redirEv.preventDefault).toHaveBeenCalledTimes(1)

  const response = wc.fireWindowOpen(url)
  expect(response).toEqual({ action: 'deny' })
  expect(navigateSpy).not.toHaveBeenCalled()
}

describe('browser host/scheme firewall (owner-driven: local/LAN allowed, metadata + non-http blocked)', () => {
  // Exhaustive per-class checks — GUARANTEE every host/scheme class is covered.
  it('allows every http(s) target incl. local/LAN (no preventDefault; window.open re-navigates to it)', () => {
    for (const url of ALLOWED_URLS) assertFirewallAllows(url, url)
  })

  it('upgrades a bare public host to https and re-navigates to the validated target', () => {
    const { wc, navigateSpy } = firewallHarness()
    const response = wc.fireWindowOpen('example.com')
    expect(response).toEqual({ action: 'deny' })
    expect(navigateSpy).toHaveBeenCalledWith('https://example.com/', 'assistant')
  })

  it('allows about:blank (window.open re-navigates to about:blank)', () => {
    const { wc, navigateSpy } = firewallHarness()
    const response = wc.fireWindowOpen('about:blank')
    expect(response).toEqual({ action: 'deny' })
    expect(navigateSpy).toHaveBeenCalledWith('about:blank', 'assistant')
  })

  for (const { label, url } of BLOCKED_URLS) {
    it(`blocks ${label} across will-navigate, will-redirect, and window.open`, () => {
      assertFirewallBlocks(url)
    })
  }

  // Property-based (seeded): for ANY random pick, allowed⇒permitted and blocked⇒refused.
  it('property: random allowed URLs are always permitted; random blocked URLs always refused', () => {
    const rng = makeRng(0x5afe_c0de)
    for (let i = 0; i < 200; i++) {
      const allowed = ALLOWED_URLS[Math.floor(rng() * ALLOWED_URLS.length)]!
      assertFirewallAllows(allowed, allowed)
      const blocked = BLOCKED_URLS[Math.floor(rng() * BLOCKED_URLS.length)]!
      assertFirewallBlocks(blocked.url)
    }
  })
})

// ── Preservation · the data-codexa-ref click-map + click-by-ref are intact ────
// Task 9.3 only ADDED a staleness signal (armed by snapshot(), fired on nav).
// The numbered click-map contract and ref-based targeting (clickRef / fillRef)
// plus inspectAt are unchanged — this is the browser preservation half of P22.
describe('browser snapshot + click-by-ref preservation (task 9.4, Property 22)', () => {
  it('snapshot() returns the numbered data-codexa-ref click-map unchanged', async () => {
    const { controller, wc } = harness()
    wc.snapshotText = '#0 <a> Home [/]\n#1 <input text> Email\n#2 <button submit> Send'
    const map = await controller.snapshot()
    expect(map).toBe('#0 <a> Home [/]\n#1 <input text> Email\n#2 <button submit> Send')
    expect(map).toContain('#0')
    expect(map).toContain('#1')
    expect(map).toContain('#2')
  })

  it('snapshot() with no interactive elements returns the stable placeholder', async () => {
    const { controller, wc } = harness()
    wc.snapshotText = ''
    const map = await controller.snapshot()
    expect(map).toBe('(no interactive elements found)')
  })

  it('clickRef(ref) returns true when the ref resolves, false when it does not', async () => {
    const { controller, wc } = harness()
    expect(await controller.clickRef(0)).toBe(true)
    wc.refActionResult = false
    expect(await controller.clickRef(999)).toBe(false)
  })

  it('fillRef(ref, text) returns true when the ref resolves, false when it does not', async () => {
    const { controller, wc } = harness()
    expect(await controller.fillRef(1, 'hello@example.com')).toBe(true)
    wc.refActionResult = false
    expect(await controller.fillRef(999, 'x')).toBe(false)
  })

  // fillRef used to drive the native `value` setter and dispatch synthetic
  // input/change events — a filled field with ZERO keystroke history, which both
  // broke keystroke-guarded forms and was a known automation signature. It now
  // types for real; assert the page would observe the actual characters.
  it('fillRef types real per-character key events rather than assigning value', async () => {
    const { controller, wc } = harness()
    await controller.fillRef(1, 'ab@c')
    expect(wc.typedText()).toBe('ab@c')
    // Every character is a full keyDown → char → keyUp triple.
    for (const kind of ['keyDown', 'char', 'keyUp']) {
      const count = wc.inputEvents.filter((e) => e.type === kind && e.keyCode === 'a').length
      expect(count).toBe(1)
    }
  })

  it('fillRef on an unresolved ref emits no input events at all', async () => {
    const { controller, wc } = harness()
    wc.refActionResult = false
    expect(await controller.fillRef(999, 'should-not-type')).toBe(false)
    expect(wc.inputEvents).toHaveLength(0)
  })

  it('inspectAt(nx, ny) returns the parsed inspection augmented with the page URL', async () => {
    const { controller, wc } = harness()
    wc.url = 'https://example.com/page'
    const info = await controller.inspectAt(0.5, 0.5)
    expect(info).not.toBeNull()
    expect(info!.selector).toBe('a#home')
    expect(info!.tag).toBe('a')
    expect(info!.url).toBe('https://example.com/page')
  })

  it('inspectAt returns null when the injected read yields a non-JSON string', async () => {
    const { controller, wc } = harness()
    wc.inspectJson = 'not-json'
    const info = await controller.inspectAt(0.5, 0.5)
    expect(info).toBeNull()
  })
})
