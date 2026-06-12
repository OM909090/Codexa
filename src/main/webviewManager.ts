import { WebContents } from 'electron'

let activeWebview: WebContents | null = null

export function setActiveWebview(wv: WebContents | null): void {
  // Drop the previous reference's listeners (if any) so a stale webview
  // cannot trigger a tool call after the user switches tabs.
  if (activeWebview && activeWebview !== wv) {
    try { activeWebview.removeAllListeners('destroyed') } catch { /* ignore */ }
    activeWebview = null
  }
  activeWebview = wv
  if (wv) {
    // Auto-clear when the webview goes away (closed tab, crashed renderer, etc.)
    wv.once('destroyed', () => {
      if (activeWebview === wv) activeWebview = null
    })
  }
}

export function getActiveWebview(): WebContents | null {
  return activeWebview
}

export function clearActiveWebview(): void {
  if (activeWebview) {
    try { activeWebview.removeAllListeners('destroyed') } catch { /* ignore */ }
    activeWebview = null
  }
}
