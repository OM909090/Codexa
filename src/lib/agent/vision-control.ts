/**
 * Vision Control - Manages the live browser/desktop view and agent visualization.
 *
 * In the new embedded-browser model, the right panel hosts a real Tauri child
 * Webview, so the user already sees the browser live — no need to poll
 * screenshots into an <img>. We only fall back to screenshot polling when the
 * chromiumoxide path is in use (no embedded browser available).
 */
import { invoke } from '@tauri-apps/api/core'
import { useVisionStore } from '@/stores/use-vision-store'
import { useAgentStore } from '@/stores/use-agent-store'
import type { VisionAction } from '@/stores/use-vision-store'

let screenshotInterval: ReturnType<typeof setInterval> | null = null
let previousPanelView: string | null = null
let isStreamActive = false
let actionIdCounter = 0
let embeddedActive = false

async function detectEmbedded(): Promise<boolean> {
  try {
    const status = await invoke<{ exists: boolean }>('embedded_browser_status')
    return !!status?.exists
  } catch {
    return false
  }
}

/**
 * Start the vision/control session.
 * Switches the right panel to the browser view and waits for the embedded
 * webview to mount (BrowserVisionPanel auto-launches on mount). If the
 * webview doesn't come up within ~3s, falls back to a direct
 * embedded_browser_show call with default bounds. Chromiumoxide polling is
 * only used as a last resort.
 */
export async function startVisionStream(): Promise<void> {
  if (isStreamActive) return
  isStreamActive = true

  const store = useVisionStore.getState()
  store.setAgentControlling(true)
  store.setActive(true)

  // Auto-switch right panel to browser view
  try {
    const { useSettingsStore } = await import('@/stores/use-settings-store')
    const settings = useSettingsStore.getState()
    if (settings.rightPanelView !== 'browser') {
      previousPanelView = settings.rightPanelView
      settings.setRightPanelView('browser')
    }
    if (settings.rightPanelVisible === false && typeof settings.setRightPanelVisible === 'function') {
      settings.setRightPanelVisible(true)
    }
  } catch { /* settings store not available */ }

  // Give BrowserVisionPanel up to 3.5s to auto-mount the webview. The panel's
  // status-check effect kicks off embedded_browser_show after ~80ms; this
  // poll catches it as soon as it lands.
  const start = Date.now()
  while (Date.now() - start < 3500) {
    embeddedActive = await detectEmbedded()
    if (embeddedActive) break
    await new Promise(r => setTimeout(r, 150))
  }

  if (embeddedActive) {
    // Embedded path: the webview is live, the user sees it in the right
    // panel. No screenshot polling. Just clear any old screenshot the
    // previous chromium path may have left around.
    useVisionStore.getState().setScreenshot(null)
    return
  }

  // Embedded webview didn't come up. Last-resort: try to mount directly with
  // default bounds so subsequent browserNavigate / click_at calls don't fall
  // back to chromiumoxide.
  try {
    await invoke('embedded_browser_show', {
      url: 'about:blank',
      x: 600, y: 80, width: 760, height: 600,
    })
    embeddedActive = await detectEmbedded()
  } catch { /* ignore */ }

  if (embeddedActive) {
    useVisionStore.getState().setScreenshot(null)
    return
  }

  // Truly no embedded available. Fall back to chromiumoxide polling.
  console.warn('[VisionControl] Embedded browser unavailable, falling back to chromiumoxide polling')
  await takeVisionScreenshot()
  if (screenshotInterval) clearInterval(screenshotInterval)
  screenshotInterval = setInterval(async () => {
    if (!isStreamActive) {
      if (screenshotInterval) clearInterval(screenshotInterval)
      screenshotInterval = null
      return
    }
    await takeVisionScreenshot()
  }, 500) // 500ms is plenty; 200ms was causing lock contention
}

/**
 * Stop streaming and restore previous panel view
 */
export function stopVisionStream(): void {
  isStreamActive = false
  if (screenshotInterval) {
    clearInterval(screenshotInterval)
    screenshotInterval = null
  }
  useVisionStore.getState().setAgentControlling(false)
  useVisionStore.getState().setActive(false)

  if (previousPanelView) {
    const view = previousPanelView
    previousPanelView = null
    import('@/stores/use-settings-store').then(({ useSettingsStore }) => {
      const settings = useSettingsStore.getState()
      settings.setRightPanelView(view as 'editor' | 'terminal' | 'filetree' | 'browser')
    }).catch(() => {})
  }
}

/**
 * Take a screenshot (chromiumoxide fallback only — embedded mode is live).
 */
export async function takeVisionScreenshot(): Promise<void> {
  if (embeddedActive) return
  try {
    const screenshot = await invoke<string>('browser_screenshot')
    if (screenshot) useVisionStore.getState().setScreenshot(screenshot)
  } catch (err) {
    console.debug('[VisionControl] Screenshot failed:', err)
  }
}

/**
 * Ensure the right panel is showing the browser view without starting screenshot stream.
 */
export async function ensureBrowserPanel(): Promise<void> {
  try {
    const { useSettingsStore } = await import('@/stores/use-settings-store')
    const settings = useSettingsStore.getState()
    if (settings.rightPanelView !== 'browser') {
      previousPanelView = settings.rightPanelView
      settings.setRightPanelView('browser')
    }
  } catch { /* settings store not available */ }
  embeddedActive = await detectEmbedded()
}

/**
 * Record a vision action (updates the action overlay and history).
 */
export function recordVisionAction(action: Omit<VisionAction, 'timestamp'>): void {
  const store = useVisionStore.getState()
  const fullAction: VisionAction = { ...action, timestamp: Date.now() }

  store.setAgentControlling(true)
  store.setCurrentAction(fullAction)
  store.addToHistory(fullAction)

  if (action.x !== undefined && action.y !== undefined) {
    store.updateCursor(action.x, action.y)
  }

  try {
    const agentStore = useAgentStore.getState()
    const actionId = `vision-action-${++actionIdCounter}`
    let executionStep = ''
    if (action.raw) {
      executionStep = `Browser ${action.raw}`
    } else if (action.type) {
      executionStep = `Browser ${action.type}`
      if (action.x !== undefined && action.y !== undefined) {
        executionStep += `(${Math.round(action.x)}, ${Math.round(action.y)})`
      }
    }
    if (executionStep) {
      agentStore.addAgentMessage({
        id: actionId,
        role: 'agent',
        type: 'thinking',
        content: executionStep,
        timestamp: Date.now(),
      })
    }
  } catch {
    /* agent store not available */
  }
}

export function clearVisionAction(): void {
  useVisionStore.getState().setCurrentAction(null)
}

export function resetVisionOnPanelChange(): void {
  const store = useVisionStore.getState()
  store.setActive(false)
  store.setCurrentAction(null)
  store.clearHistory()
}

/**
 * Execute a browser action with vision visualization.
 * Skips before/after screenshots in embedded mode (the webview is live anyway).
 */
export async function executeWithVision(
  actionType: string,
  actionFn: () => Promise<void>,
  thought?: string,
  raw?: string,
  coords?: { x?: number; y?: number }
): Promise<void> {
  const store = useVisionStore.getState()

  ensureBrowserPanel().catch(() => {})

  recordVisionAction({
    type: actionType,
    status: 'running',
    thought,
    raw,
    x: coords?.x,
    y: coords?.y,
  })

  try {
    const agentStore = useAgentStore.getState()
    if (agentStore.agentState === 'thinking') {
      agentStore.setAgentState('applying')
    }
  } catch { /* ignore */ }

  try {
    if (!embeddedActive) await takeVisionScreenshot()
    await new Promise(r => setTimeout(r, 80))
    await actionFn()
    if (!embeddedActive) await takeVisionScreenshot()

    store.setCurrentAction({ ...store.currentAction!, status: 'success' })

    const history = store.actionHistory
    if (history.length > 0) {
      const last = history[history.length - 1]
      if (last.status === 'running') {
        store.addToHistory({ ...last, status: 'success' })
      }
    }
  } catch (error) {
    store.setCurrentAction({ ...store.currentAction!, status: 'failed' })

    const history = store.actionHistory
    if (history.length > 0) {
      const last = history[history.length - 1]
      if (last.status === 'running') {
        store.addToHistory({ ...last, status: 'failed' })
      }
    }
    throw error
  }
}

/**
 * Wait helper with vision visualization.
 */
export async function waitWithVision(seconds: number): Promise<void> {
  const store = useVisionStore.getState()
  await ensureBrowserPanel()
  recordVisionAction({
    type: 'wait',
    status: 'running',
    thought: `Waiting ${seconds}s for page to load/change...`,
    raw: `wait(${seconds})`,
  })

  // Just sleep — no screenshot polling needed in embedded mode.
  // Cap the wait at 30s to avoid hanging.
  const cappedSeconds = Math.min(Math.max(0.1, seconds), 30)
  await new Promise(r => setTimeout(r, cappedSeconds * 1000))

  if (!embeddedActive) await takeVisionScreenshot()

  store.setCurrentAction({ ...store.currentAction!, status: 'success' })
}

/**
 * Navigate with vision.
 */
export async function navigateWithVision(url: string): Promise<void> {
  const { browserNavigate } = await import('./browser-control')

  await ensureBrowserPanel()

  recordVisionAction({
    type: 'navigate',
    status: 'running',
    thought: `Navigating to ${url}...`,
    raw: `navigate_to(url="${url}")`,
  })

  try {
    await browserNavigate(url)
    await new Promise(r => setTimeout(r, 500))
    if (!embeddedActive) await takeVisionScreenshot()

    useVisionStore.getState().setCurrentAction({
      ...useVisionStore.getState().currentAction!,
      status: 'success',
    })
  } catch (error) {
    useVisionStore.getState().setCurrentAction({
      ...useVisionStore.getState().currentAction!,
      status: 'failed',
    })
    throw error
  }
}

/**
 * Check browser health status (reports embedded if present, otherwise chromium).
 */
export async function checkBrowserHealth(): Promise<{
  ok: boolean
  status: string
  hasBrowser: boolean
  hasPage: boolean
  url?: string
  error?: string
  mode: 'embedded' | 'chromium' | 'none'
}> {
  try {
    const embedded = await invoke<{ exists: boolean; url?: string; last_error?: string }>('embedded_browser_status')
    if (embedded?.exists) {
      return {
        ok: true,
        status: 'ok:embedded',
        hasBrowser: true,
        hasPage: true,
        url: embedded.url,
        error: embedded.last_error,
        mode: 'embedded',
      }
    }
  } catch { /* fall through */ }

  try {
    const { browserStatus } = await import('./browser-control')
    const status = await browserStatus()
    return {
      ok: status.has_browser && status.has_page && status.status.startsWith('ok:'),
      status: status.status,
      hasBrowser: status.has_browser,
      hasPage: status.has_page,
      url: status.url,
      error: status.last_error,
      mode: status.has_browser ? 'chromium' : 'none',
    }
  } catch (err) {
    return {
      ok: false,
      status: 'unknown',
      hasBrowser: false,
      hasPage: false,
      error: err instanceof Error ? err.message : String(err),
      mode: 'none',
    }
  }
}

export async function killBrowserAndClear(): Promise<void> {
  try {
    const { browserKill } = await import('./browser-control')
    await browserKill()
  } catch (err) {
    console.warn('[VisionControl] Failed to kill browser:', err)
  }
  stopVisionStream()
  useVisionStore.getState().setScreenshot(null)
  useVisionStore.getState().clearHistory()
}
