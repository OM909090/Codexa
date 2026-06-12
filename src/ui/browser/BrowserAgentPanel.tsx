import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useUIStore } from '../../store/uiStore'

/** Embedded browser (top) + GUI Agent Operation panel (bottom). */
export const BrowserAgentPanel: React.FC = () => {
  const isBrowserRunning = useUIStore((s) => s.isBrowserRunning)
  const browserThought = useUIStore((s) => s.browserThought)
  const browserAction = useUIStore((s) => s.browserAction)
  const browserCommand = useUIStore((s) => s.browserCommand)
  const browserScreenshot = useUIStore((s) => s.browserScreenshot)
  const stopBrowserAgent = useUIStore((s) => s.stopBrowserAgent)
  const setBrowserUrl = useUIStore((s) => s.setBrowserUrl)
  const setBrowserTitle = useUIStore((s) => s.setBrowserTitle)
  const setBrowserNavState = useUIStore((s) => s.setBrowserNavState)
  const setBrowserLoading = useUIStore((s) => s.setBrowserLoading)
  const browserUrl = useUIStore((s) => s.browserUrl)
  const browserIsLoading = useUIStore((s) => s.browserIsLoading)
  const browserCanGoBack = useUIStore((s) => s.browserCanGoBack)
  const browserCanGoForward = useUIStore((s) => s.browserCanGoForward)

  const webviewRef = useRef<Electron.WebviewTag | null>(null)
  const webviewContainerRef = useRef<HTMLDivElement>(null)
  const [urlInput, setUrlInput] = useState(browserUrl)
  const [opPanelHeight, setOpPanelHeight] = useState(200)
  const [isResizing, setIsResizing] = useState(false)

  useEffect(() => {
    setUrlInput(browserUrl)
  }, [browserUrl])

  useEffect(() => {
    const wv = webviewRef.current
    if (!wv) return
    const onDomReady = () => {
      try {
        window.agentAPI?.notifyWebviewReady?.()
      } catch { /* best-effort */ }
    }
    wv.addEventListener('dom-ready', onDomReady)
    return () => wv.removeEventListener('dom-ready', onDomReady)
  }, [])

  useEffect(() => {
    const wv = webviewRef.current
    if (!wv) return

    const onNavStart = () => setBrowserLoading(true)
    const onNavFinish = () => {
      setBrowserLoading(false)
      if (wv) {
        setBrowserUrl(wv.getURL())
        setBrowserNavState(wv.canGoBack(), wv.canGoForward())
      }
    }
    const onTitleUpdate = (e: Electron.PageTitleUpdatedEvent) => setBrowserTitle(e.title)
    const onDidNavigate = (e: Electron.DidNavigateEvent) => {
      setBrowserUrl(e.url)
      if (wv) setBrowserNavState(wv.canGoBack(), wv.canGoForward())
    }
    const onDidNavigateInPage = (e: Electron.DidNavigateInPageEvent) => {
      setBrowserUrl(e.url)
      if (wv) setBrowserNavState(wv.canGoBack(), wv.canGoForward())
    }
    const onNewWindow = (e: any) => {
      const targetUrl = (e as any).url as string | undefined
      if (targetUrl && wv) wv.loadURL(targetUrl)
      else try { (e as any).preventDefault?.() } catch { /* ignore */ }
    }

    wv.addEventListener('did-start-loading', onNavStart)
    wv.addEventListener('did-stop-loading', onNavFinish)
    wv.addEventListener('page-title-updated', onTitleUpdate)
    wv.addEventListener('did-navigate', onDidNavigate)
    wv.addEventListener('did-navigate-in-page', onDidNavigateInPage)
    wv.addEventListener('new-window', onNewWindow)

    return () => {
      wv.removeEventListener('did-start-loading', onNavStart)
      wv.removeEventListener('did-stop-loading', onNavFinish)
      wv.removeEventListener('page-title-updated', onTitleUpdate)
      wv.removeEventListener('did-navigate', onDidNavigate)
      wv.removeEventListener('did-navigate-in-page', onDidNavigateInPage)
      wv.removeEventListener('new-window', onNewWindow)
    }
  }, [setBrowserUrl, setBrowserTitle, setBrowserNavState, setBrowserLoading])

  useEffect(() => {
    const container = webviewContainerRef.current
    if (!container) return

    const ro = new ResizeObserver(() => {
      const wv = webviewRef.current
      if (!wv) return
      try {
        const rect = container.getBoundingClientRect()
        wv.style.width = `${Math.floor(rect.width)}px`
        wv.style.height = `${Math.floor(rect.height)}px`
      } catch { /* ignore */ }
    })
    ro.observe(container)
    return () => ro.disconnect()
  }, [opPanelHeight])

  const navigateTo = useCallback(
    (url: string) => {
      const wv = webviewRef.current
      if (!wv) return
      let target = url.trim()
      if (!target) return
      if (!/^https?:\/\//i.test(target) && !target.startsWith('about:')) {
        target = /^[\w.-]+\.\w{2,}/.test(target)
          ? `https://${target}`
          : `https://www.google.com/search?q=${encodeURIComponent(target)}`
      }
      setBrowserUrl(target)
      wv.loadURL(target)
    },
    [setBrowserUrl],
  )

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    navigateTo(urlInput)
  }

  const handleOpResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    setIsResizing(true)
    const startY = e.clientY
    const startH = opPanelHeight
    const onDrag = (ev: MouseEvent) => {
      setOpPanelHeight(Math.max(120, Math.min(400, startH - (ev.clientY - startY))))
    }
    const onUp = () => {
      setIsResizing(false)
      document.removeEventListener('mousemove', onDrag)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onDrag)
    document.addEventListener('mouseup', onUp)
  }, [opPanelHeight])

  const statusLabel = isBrowserRunning ? 'Running' : browserThought ? 'Success' : 'Idle'

  return (
    <div
      className="flex flex-col h-full w-full bg-black"
      style={{ userSelect: isResizing ? 'none' : 'auto' }}
    >
      <div className="flex flex-col flex-1 min-h-0">
        <div className="flex items-center h-9 px-2 gap-1.5 bg-[var(--bg-mantle)] border-b border-[var(--border-default)] shrink-0">
          <button
            type="button"
            onClick={() => webviewRef.current?.goBack()}
            disabled={!browserCanGoBack}
            className="w-6 h-6 flex items-center justify-center text-[var(--text-secondary)] hover:text-white disabled:opacity-30 rounded hover:bg-[var(--hover)]"
          >
            ←
          </button>
          <button
            type="button"
            onClick={() => webviewRef.current?.goForward()}
            disabled={!browserCanGoForward}
            className="w-6 h-6 flex items-center justify-center text-[var(--text-secondary)] hover:text-white disabled:opacity-30 rounded hover:bg-[var(--hover)]"
          >
            →
          </button>
          <button
            type="button"
            onClick={() => (browserIsLoading ? webviewRef.current?.stop() : webviewRef.current?.reload())}
            className="w-6 h-6 flex items-center justify-center text-[var(--text-secondary)] hover:text-white rounded hover:bg-[var(--hover)]"
          >
            {browserIsLoading ? '✕' : '⟲'}
          </button>
          <form onSubmit={handleUrlSubmit} className="flex-1 min-w-0">
            <div className="flex items-center h-[26px] bg-[var(--bg-input)] border border-[var(--border-default)] rounded px-2 focus-within:border-white transition-colors">
              <input
                type="text"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                className="flex-1 bg-transparent text-[12px] text-white outline-none min-w-0"
                placeholder="Enter URL…"
                spellCheck={false}
              />
            </div>
          </form>
        </div>

        <div ref={webviewContainerRef} className="flex-1 relative overflow-hidden bg-black">
          <webview
            ref={webviewRef as any}
            src={browserUrl === 'about:blank' ? 'https://www.google.com' : browserUrl}
            className="absolute top-0 left-0"
            style={{ width: '100%', height: '100%', display: 'flex' }}
            {...({
              allowPopups: 'true',
              partition: 'persist:antigravity-browser',
              webpreferences: 'contextIsolation=yes',
            } as any)}
          />
        </div>
      </div>

      <div
        onMouseDown={handleOpResizeStart}
        className={`h-1 shrink-0 bg-[var(--border-default)] hover:bg-white cursor-row-resize transition-colors ${isResizing ? 'bg-white' : ''}`}
      />

      <div
        className="shrink-0 flex flex-col border-t border-[var(--border-default)] bg-[var(--bg-mantle)]"
        style={{ height: opPanelHeight }}
      >
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--border-default)]">
          <span className="text-[11px] font-semibold text-white tracking-wide">GUI Agent Operation</span>
          <div className="flex items-center gap-2">
            <span className={`text-[10px] px-2 py-0.5 rounded-full border ${
              isBrowserRunning
                ? 'border-white/30 text-white animate-pulse'
                : 'border-[var(--border-strong)] text-[var(--text-muted)]'
            }`}>
              {statusLabel}
            </span>
            {isBrowserRunning && (
              <button
                type="button"
                onClick={stopBrowserAgent}
                className="text-[10px] px-2 py-0.5 rounded border border-[var(--border-strong)] text-[var(--text-secondary)] hover:text-white hover:border-white transition-colors"
              >
                Stop
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-3 py-2 space-y-2 scroll-hover">
          {browserScreenshot && (
            <div className="rounded-lg border border-[var(--border-default)] overflow-hidden mb-2">
              <img src={browserScreenshot} alt="Browser capture" className="w-full max-h-24 object-cover object-top opacity-90" />
            </div>
          )}
          {browserThought && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-faint)] mb-0.5 font-semibold">Thought</div>
              <p className="text-[12px] text-[var(--text-secondary)] leading-relaxed">{browserThought}</p>
            </div>
          )}
          {browserAction && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-faint)] mb-0.5 font-semibold">Action</div>
              <p className="text-[12px] text-white font-medium">{browserAction}</p>
            </div>
          )}
          {browserCommand && (
            <div>
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-faint)] mb-0.5 font-semibold">Action Command</div>
              <pre className="text-[11px] font-mono text-[var(--text-primary)] bg-black border border-[var(--border-default)] rounded-lg px-2.5 py-2 overflow-x-auto whitespace-pre-wrap break-all">
                {browserCommand}
              </pre>
            </div>
          )}
          {!browserThought && !browserAction && !browserCommand && !browserScreenshot && (
            <p className="text-[11px] text-[var(--text-faint)] text-center py-4">Agent browser operations will appear here</p>
          )}
        </div>
      </div>
    </div>
  )
}
