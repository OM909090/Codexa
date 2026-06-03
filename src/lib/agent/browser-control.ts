import { invoke } from '@tauri-apps/api/core'

// ── Backend selection ────────────────────────────────────────────────────────
// Two execution paths exist:
//   1. embedded_browser_* — Tauri child Webview mounted in the right panel.
//      Primary path for visible UI sessions. Fast, no external Chromium window,
//      no chromiumoxide lock contention.
//   2. browser_*  — chromiumoxide-driven external Chromium process.
//      Legacy / fallback path for headless contexts where no UI is present.
//
// Every function tries embedded first; if the embedded browser isn't initialized,
// it auto-mounts the right panel and retries. If that still fails (no main
// window, truly headless), it falls back to the chromiumoxide path.

type EmbeddedStatus = { exists: boolean; url?: string; last_error?: string }

async function getEmbeddedStatus(): Promise<EmbeddedStatus | null> {
  try {
    return await invoke<EmbeddedStatus>('embedded_browser_status')
  } catch {
    return null
  }
}

async function ensureBrowserPanel(): Promise<void> {
  try {
    const { useSettingsStore } = await import('@/stores/use-settings-store')
    const settings = useSettingsStore.getState()
    if (settings.rightPanelView !== 'browser') {
      settings.setRightPanelView('browser')
    }
    if (!settings.rightPanelVisible && typeof settings.setRightPanelVisible === 'function') {
      settings.setRightPanelVisible(true)
    }
  } catch { /* settings store unavailable */ }
}

async function ensureEmbeddedReady(navigateTo?: string): Promise<boolean> {
  let status = await getEmbeddedStatus()
  if (status?.exists) return true

  // Try to mount the right panel so BrowserVisionPanel can render and call
  // embedded_browser_show with its anchor's bounds.
  await ensureBrowserPanel()

  // Poll up to 5s for the panel to mount and call embedded_browser_show.
  const start = Date.now()
  while (Date.now() - start < 5000) {
    await new Promise(r => setTimeout(r, 200))
    status = await getEmbeddedStatus()
    if (status?.exists) return true
  }

  // Last resort: try to mount directly with default bounds.
  if (navigateTo) {
    try {
      await invoke('embedded_browser_show', {
        url: navigateTo,
        x: 600, y: 80, width: 760, height: 600,
      })
      return true
    } catch { /* fall through */ }
  }
  return false
}

async function tryEmbedded<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  const status = await getEmbeddedStatus()
  if (!status?.exists) return { ok: false }
  try {
    const value = await fn()
    return { ok: true, value }
  } catch (err) {
    console.debug('[browser-control] embedded call failed, falling back:', err)
    return { ok: false }
  }
}

// ── Public API (matches previous signatures) ─────────────────────────────────

export async function browserNavigate(url: string): Promise<string> {
  const ready = await ensureEmbeddedReady(url)
  if (ready) {
    const r = await tryEmbedded(() => invoke<void>('embedded_browser_navigate', { url }))
    if (r.ok) return `Navigated to ${url}`
  }
  return invoke<string>('browser_navigate', { url })
}

export async function browserClick(x: number, y: number): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_click', { x, y }))
  if (r.ok) return
  await invoke('browser_click', { x, y })
}

export async function browserDoubleClick(x: number, y: number): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_double_click', { x, y }))
  if (r.ok) return
  await invoke('browser_double_click', { x, y })
}

export async function browserRightClick(x: number, y: number): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_right_click', { x, y }))
  if (r.ok) return
  await invoke('browser_right_click', { x, y })
}

export async function browserMouseMove(x: number, y: number): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_mouse_move', { x, y }))
  if (r.ok) return
  await invoke('browser_mouse_move', { x, y })
}

export async function browserDrag(x1: number, y1: number, x2: number, y2: number): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_drag', { x1, y1, x2, y2 }))
  if (r.ok) return
  await invoke('browser_drag', { x1, y1, x2, y2 })
}

export async function browserTypeText(text: string): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_type', { text }))
  if (r.ok) return
  await invoke('browser_type_text', { text })
}

export async function browserHotkey(keys: string): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_hotkey', { keys }))
  if (r.ok) return
  await invoke('browser_hotkey', { keys })
}

export async function browserScroll(x: number, y: number, direction: string): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_scroll', { x, y, direction }))
  if (r.ok) return
  await invoke('browser_scroll', { x, y, direction })
}

export async function browserBack(): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_back'))
  if (r.ok) return
  await invoke('browser_back')
}

export async function browserForward(): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_forward'))
  if (r.ok) return
  await invoke('browser_forward')
}

export async function browserRefresh(): Promise<void> {
  const r = await tryEmbedded(() => invoke<void>('embedded_browser_refresh'))
  if (r.ok) return
  await invoke('browser_refresh')
}

export async function browserGetUrl(): Promise<string> {
  const r = await tryEmbedded(() => invoke<string>('embedded_browser_get_url'))
  if (r.ok) return r.value
  return invoke<string>('browser_get_url')
}

// Screen size: embedded webview uses anchor bounds via JS. Fall back to chromium.
export async function browserGetScreenSize(): Promise<{ width: number; height: number }> {
  const r = await tryEmbedded(async () => {
    const json = await invoke<string>('embedded_browser_eval', { js: '[window.innerWidth, window.innerHeight]' })
    const arr = JSON.parse(json) as [number, number]
    return arr
  })
  if (r.ok) return { width: r.value[0], height: r.value[1] }
  const [width, height] = await invoke<[number, number]>('browser_get_screen_size')
  return { width, height }
}

export async function browserScreenshot(): Promise<string> {
  // Embedded mode: the user actually sees the live webview — no screenshot
  // needed for visual feedback. The chromiumoxide path is the only one that
  // can produce a PNG. If embedded is active, return a stub.
  const status = await getEmbeddedStatus()
  if (status?.exists) return ''
  return invoke<string>('browser_screenshot')
}

export async function browserEvaluate(js: string): Promise<string> {
  const r = await tryEmbedded(() => invoke<string>('embedded_browser_eval', { js }))
  if (r.ok) return r.value
  return invoke<string>('browser_evaluate', { js })
}

export async function browserGetContent(): Promise<string> {
  const r = await tryEmbedded(async () => {
    const json = await invoke<string>('embedded_browser_eval', { js: 'document.documentElement.outerHTML' })
    return JSON.parse(json) as string
  })
  if (r.ok) return r.value
  return invoke<string>('browser_get_content')
}

export async function browserReadText(): Promise<string> {
  const r = await tryEmbedded(() => invoke<string>('embedded_browser_read_text'))
  if (r.ok) return r.value
  return invoke<string>('browser_read_text')
}

export async function browserWait(seconds: number): Promise<void> {
  await new Promise(r => setTimeout(r, Math.max(0, seconds * 1000)))
}

export async function browserStatus(): Promise<{
  status: string
  has_browser: boolean
  has_page: boolean
  url?: string
  last_error?: string
}> {
  const embedded = await getEmbeddedStatus()
  if (embedded?.exists) {
    return {
      status: 'ok:embedded',
      has_browser: true,
      has_page: true,
      url: embedded.url,
      last_error: embedded.last_error,
    }
  }
  return invoke('browser_status')
}

export async function browserKill(): Promise<void> {
  // FIX: best-effort teardown — the webview may already be gone (e.g. the
  // user closed the panel) and the underlying Tauri command may error.
  // We don't want to surface that to callers since `browserKill` is the
  // last step of a teardown sequence.
  try { await invoke('embedded_browser_destroy') } catch { /* best-effort */ }
  try { await invoke('browser_kill') } catch { /* best-effort */ }
}

export async function browserCheckSetup(): Promise<{
  available: boolean
  path: string
  checked: string[]
  message: string
  mode: 'embedded' | 'chromium' | 'none'
}> {
  // Embedded browser uses the OS system webview — always available where Tauri
  // itself runs. It will be AUTO-MOUNTED on the first navigate_to / click_at /
  // DOM-aware call, so the agent does NOT need a separate launch step.
  const embedded = await getEmbeddedStatus()
  if (embedded) {
    return {
      available: true,
      path: 'system-webview (embedded in right panel)',
      checked: [
        'embedded webview (system WebKit/WebView2) — available',
        'right panel will be shown + webview auto-mounted on first browser action',
      ],
      message: 'Embedded browser is the primary path. Just call navigate_to(url) — it will open the right panel and mount the browser automatically.',
      mode: 'embedded',
    }
  }
  try {
    const json = await invoke<string>('browser_check_setup')
    const parsed = JSON.parse(json) as { available: boolean; path: string; checked: string[]; message: string }
    return { ...parsed, mode: parsed.available ? 'chromium' : 'none' }
  } catch (err) {
    return {
      available: false,
      path: '',
      checked: [`embedded_browser_status unreachable: ${err}`],
      message: 'Neither embedded webview nor external Chromium is reachable. The Tauri shell may not be running, or the webview has been disabled.',
      mode: 'none',
    }
  }
}

// ── DOM-aware control (embedded only) ────────────────────────────────────────
// These have no chromiumoxide equivalent and require the embedded browser.

export async function browserClickSelector(selector: string): Promise<void> {
  await ensureEmbeddedReady()
  await invoke('embedded_browser_click_selector', { selector })
}

export async function browserClickText(text: string, role?: string): Promise<void> {
  await ensureEmbeddedReady()
  await invoke('embedded_browser_click_text', { text, role: role ?? null })
}

export async function browserTypeInSelector(selector: string, text: string, clear = false): Promise<void> {
  await ensureEmbeddedReady()
  await invoke('embedded_browser_type_in_selector', { selector, text, clear })
}

export async function browserDomSummary(maxItems?: number): Promise<string> {
  await ensureEmbeddedReady()
  return invoke<string>('embedded_browser_dom_summary', { maxItems: maxItems ?? null })
}
