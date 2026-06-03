import { useState, useEffect, useRef, useCallback, memo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Loader2, Check, X, ChevronDown, ChevronRight,
  Maximize2, Minimize2, Globe, Play, ArrowLeft, ArrowRight,
  RotateCw, Navigation, Clock, Target, Command, Sparkles, History
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useVisionStore, type VisionAction } from '@/stores/use-vision-store'
import { getActionVerb } from '@/lib/tool-names'
import { invoke } from '@tauri-apps/api/core'

const DEFAULT_HOME = 'https://www.google.com'

// ── Agent Controlling Pill ──
// Subtle inline indicator shown in the panel header while the agent is driving.

function AgentControllingPill({ action }: { action: VisionAction }) {
  const isRunning = action.status === 'running'
  const verb = getActionVerb(action.type)

  return (
    <motion.span
      key={`${action.timestamp}-${action.status}`}
      initial={{ opacity: 0, x: -4, scale: 0.95 }}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={{ opacity: 0, x: -4, scale: 0.95 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      className={cn(
        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-medium border leading-none",
        isRunning && "bg-blue-500/15 text-blue-300 border-blue-500/40 shadow-[0_0_8px_rgba(59,130,246,0.25)]",
        action.status === 'success' && "bg-green-500/15 text-green-300 border-green-500/40 shadow-[0_0_8px_rgba(34,197,94,0.25)]",
        action.status === 'failed' && "bg-red-500/15 text-red-300 border-red-500/40 shadow-[0_0_8px_rgba(239,68,68,0.25)]"
      )}
    >
      {isRunning ? (
        <motion.span
          animate={{ opacity: [0.35, 1, 0.35], scale: [0.85, 1, 0.85] }}
          transition={{ duration: 1.4, repeat: Infinity, ease: 'easeInOut' }}
          className="size-1.5 rounded-full bg-blue-400"
        />
      ) : action.status === 'success' ? (
        <Check className="size-3" />
      ) : (
        <X className="size-3" />
      )}
      <span className="lowercase">{verb}</span>
    </motion.span>
  )
}

// ── Panel Header (status, url, agent pill) ──

function PanelHeader({ isActive, url, pill }: { isActive: boolean; url?: string; pill?: React.ReactNode }) {
  const [time, setTime] = useState('')

  useEffect(() => {
    const update = () => {
      const now = new Date()
      setTime(now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }))
    }
    update()
    const interval = setInterval(update, 60000)
    return () => clearInterval(interval)
  }, [])

  return (
    <div className="flex items-center justify-between px-3 py-1.5 border-b border-[#1c1e26]/60 bg-[#0a0a0f]/95 shrink-0">
      <div className="flex items-center gap-2 min-w-0">
        <div className={cn(
          "size-2 rounded-full shrink-0",
          isActive ? "bg-blue-400 animate-pulse shadow-[0_0_6px_rgba(59,130,246,0.6)]" : "bg-[#374151]"
        )} />
        <span className="text-[11px] font-medium text-[#9ca3af]">
          {isActive ? 'browser_embedded_control' : 'Embedded Browser'}
        </span>
        {pill && (
          <>
            <span className="text-[#374151]">·</span>
            {pill}
          </>
        )}
      </div>
      <div className="flex items-center gap-2 min-w-0">
        {url && (
          <div className="flex items-center gap-1.5 text-[10px] text-[#6b7280] truncate max-w-[240px]">
            <Globe className="size-3 shrink-0" />
            <span className="truncate font-mono">{url}</span>
          </div>
        )}
        <span className="text-[10px] text-[#4b5563] font-mono shrink-0">{time}</span>
      </div>
    </div>
  )
}

// ── URL Bar + Navigation (always visible above the webview) ──

function NavBar({
  url,
  onChange,
  onSubmit,
  onBack,
  onForward,
  onRefresh,
  busy,
}: {
  url: string
  onChange: (u: string) => void
  onSubmit: () => void
  onBack: () => void
  onForward: () => void
  onRefresh: () => void
  busy: boolean
}) {
  return (
    <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-[#1c1e26]/60 bg-[#0d1117]/90 shrink-0">
      <button onClick={onBack} className="p-1 hover:bg-[#1a1b23] rounded transition-colors" title="Back">
        <ArrowLeft className="size-3.5 text-[#6b7280]" />
      </button>
      <button onClick={onForward} className="p-1 hover:bg-[#1a1b23] rounded transition-colors" title="Forward">
        <ArrowRight className="size-3.5 text-[#6b7280]" />
      </button>
      <button onClick={onRefresh} className="p-1 hover:bg-[#1a1b23] rounded transition-colors" title="Refresh">
        {busy ? <Loader2 className="size-3.5 text-blue-400 animate-spin" /> : <RotateCw className="size-3.5 text-[#6b7280]" />}
      </button>
      <form
        onSubmit={(e) => { e.preventDefault(); onSubmit() }}
        className="flex items-center gap-1.5 flex-1 min-w-0 bg-[#0a0a0f] border border-[#1c1e26] rounded-md px-2 py-1"
      >
        <Navigation className="size-3 text-[#4b5563] shrink-0" />
        <input
          type="text"
          value={url}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Enter URL or search..."
          className="flex-1 min-w-0 bg-transparent text-[11px] text-slate-300 placeholder:text-[#374151] outline-none font-mono"
        />
      </form>
    </div>
  )
}

// ── Bottom Action Panel (collapsible, pushes webview up when expanded) ──

function GUIAgentOperationPanel({
  action,
  collapsed,
  onToggleCollapsed,
}: {
  action: VisionAction
  collapsed: boolean
  onToggleCollapsed: () => void
}) {
  const statusConfig = {
    running: { icon: <Loader2 className="size-3 text-blue-400 animate-spin" />, label: 'Running', color: 'text-blue-400', bg: 'bg-blue-500/10', border: 'border-blue-500/30' },
    success: { icon: <Check className="size-3 text-green-400" />, label: 'Success', color: 'text-green-400', bg: 'bg-green-500/10', border: 'border-green-500/30' },
    failed: { icon: <X className="size-3 text-red-400" />, label: 'Failed', color: 'text-red-400', bg: 'bg-red-500/10', border: 'border-red-500/30' },
  }[action.status]

  return (
    <div className={cn("border-t shrink-0 bg-[#0d1117]/95", statusConfig.border)}>
      <button
        onClick={onToggleCollapsed}
        className="w-full flex items-center justify-between px-3 py-1.5 hover:bg-[#1a1b23] transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0">
          <Target className="size-3 text-[#58a6ff] shrink-0" />
          <span className="text-[11px] font-semibold text-slate-300 shrink-0">GUI Agent Operation</span>
          <span className={cn("text-[10px] px-1.5 py-0.5 rounded-full font-medium shrink-0", statusConfig.bg, statusConfig.color)}>
            {statusConfig.label}
          </span>
          {collapsed && action.thought && (
            <span className="text-[10px] text-[#6b7280] truncate ml-2">{action.thought}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {statusConfig.icon}
          <ChevronDown className={cn("size-3 text-[#4b5563] transition-transform", !collapsed && "rotate-180")} />
        </div>
      </button>
      <AnimatePresence>
        {!collapsed && (
          <motion.div
            initial={{ height: 0 }}
            animate={{ height: 'auto' }}
            exit={{ height: 0 }}
            className="overflow-hidden"
          >
            <div className="px-3 py-2 border-t border-[#1c1e26]/40 space-y-2 max-h-[200px] overflow-y-auto">
              {action.thought && (
                <div>
                  <div className="flex items-center gap-1.5 mb-1">
                    <Sparkles className="size-3 text-[#818cf8]" />
                    <span className="text-[10px] text-[#4b5563] uppercase tracking-wider font-semibold">Thought</span>
                  </div>
                  <p className="text-[12px] text-[#9ca3af] leading-relaxed pl-4 border-l-2 border-[#818cf8]/30">{action.thought}</p>
                </div>
              )}
              <div>
                <div className="flex items-center gap-1.5 mb-1">
                  <Target className="size-3 text-[#58a6ff]" />
                  <span className="text-[10px] text-[#4b5563] uppercase tracking-wider font-semibold">Action</span>
                </div>
                <p className="text-[12px] text-[#9ca3af] leading-relaxed pl-4 border-l-2 border-[#58a6ff]/30">{action.type}</p>
              </div>
              {action.raw && (
                <div>
                  <div className="flex items-center gap-1.5 mb-1">
                    <Command className="size-3 text-[#34d399]" />
                    <span className="text-[10px] text-[#4b5563] uppercase tracking-wider font-semibold">Command</span>
                  </div>
                  <code className="text-[11px] font-mono text-[#34d399] bg-[#34d399]/10 px-2.5 py-1.5 rounded block pl-4 border-l-2 border-[#34d399]/30">{action.raw}</code>
                </div>
              )}
              <div className="flex items-center gap-1.5 pt-1 border-t border-[#1c1e26]/30">
                <Clock className="size-3 text-[#4b5563]" />
                <span className="text-[10px] text-[#4b5563] font-mono">
                  {new Date(action.timestamp).toLocaleTimeString('en-US', { hour12: true, hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                </span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ── Right-side history drawer (takes layout space when open) ──

function HistoryDrawer({ actions, expanded, onToggle }: { actions: VisionAction[]; expanded: boolean; onToggle: () => void }) {
  return (
    <div className="shrink-0 flex h-full border-l border-[#1c1e26]/60 bg-[#0d1117]/95">
      <button
        onClick={onToggle}
        className="px-1 py-2 hover:bg-[#1a1b23] transition-colors flex flex-col items-center gap-1 border-r border-[#1c1e26]/40"
        title={expanded ? 'Collapse history' : 'Expand history'}
      >
        {expanded ? <ChevronRight className="size-3 text-[#4b5563]" /> : <ChevronDown className="size-3 text-[#4b5563] -rotate-90" />}
        <History className="size-3 text-[#6b7280]" />
        {actions.length > 0 && <span className="text-[9px] text-[#6b7280] font-mono">{actions.length}</span>}
      </button>
      {expanded && (
        <div className="w-[180px] overflow-y-auto">
          <div className="px-2 py-1.5 border-b border-[#1c1e26]/40">
            <span className="text-[10px] text-[#4b5563] uppercase tracking-wider font-medium">Actions</span>
          </div>
          {actions.length === 0 ? (
            <div className="px-3 py-4 text-center text-[10px] text-[#4b5563]">No actions yet</div>
          ) : (
            actions.slice(-30).reverse().map((action, i) => (
              <div key={`${action.timestamp}-${i}`} className="px-2 py-1.5 border-b border-[#1c1e26]/20 last:border-0 hover:bg-[#1a1b23]/50">
                <div className="flex items-center gap-1.5">
                  {action.status === 'running' ? (
                    <Loader2 className="size-2.5 text-blue-400 animate-spin shrink-0" />
                  ) : action.status === 'success' ? (
                    <Check className="size-2.5 text-green-400 shrink-0" />
                  ) : (
                    <X className="size-2.5 text-red-400 shrink-0" />
                  )}
                  <span className="text-[10px] font-mono text-slate-300 truncate">{action.type}</span>
                </div>
                {action.thought && (
                  <p className="text-[9px] text-[#4b5563] mt-0.5 truncate ml-4">{action.thought}</p>
                )}
              </div>
            ))
          )}
        </div>
      )}
    </div>
  )
}

// ── Main Embedded Browser Panel ──

export const BrowserVisionPanel = memo(function BrowserVisionPanel() {
  const { isActive, controlledByAgent, currentAction, actionHistory } = useVisionStore()
  const [isFullscreen, setIsFullscreen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const anchorRef = useRef<HTMLDivElement>(null)
  const [browserLaunched, setBrowserLaunched] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [launchError, setLaunchError] = useState<string | null>(null)
  const [urlInput, setUrlInput] = useState('')
  const [currentUrl, setCurrentUrl] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [historyExpanded, setHistoryExpanded] = useState(false)
  const [actionCollapsed, setActionCollapsed] = useState(true)

  // ─── Bounds reporter ─────────────────────────────────────────────────────
  // Watch the anchor div and tell Rust where to place/resize the child webview.
  const reportBounds = useCallback(async () => {
    if (!anchorRef.current || !browserLaunched) return
    const rect = anchorRef.current.getBoundingClientRect()
    if (rect.width < 20 || rect.height < 20) return
    try {
      await invoke('embedded_browser_set_bounds', {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
    } catch (err) {
      console.debug('[EmbeddedBrowser] set_bounds failed:', err)
    }
  }, [browserLaunched])

  useEffect(() => {
    if (!anchorRef.current) return
    const el = anchorRef.current
    const ro = new ResizeObserver(() => { void reportBounds() })
    ro.observe(el)
    window.addEventListener('resize', reportBounds)
    void reportBounds()
    // Also re-report after a short delay to catch layout shifts from animations
    const t = setTimeout(reportBounds, 200)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', reportBounds)
      clearTimeout(t)
    }
  }, [reportBounds, historyExpanded, actionCollapsed, currentAction])

  // ─── Initial setup: check status, restore last URL, auto-resume hidden webview,
  //    or AUTO-MOUNT if no webview exists (driven by the agent via navigate_to) ─
  useEffect(() => {
    let cancelled = false
    const check = async () => {
      try {
        const status = await invoke<{ exists: boolean; url: string; last_error?: string }>('embedded_browser_status')
        if (cancelled) return
        if (status.exists) {
          setBrowserLaunched(true)
          const url = status.url || DEFAULT_HOME
          if (status.url) {
            setCurrentUrl(status.url)
            setUrlInput(status.url)
          }
          // If the webview exists (panel was previously hidden via embedded_browser_hide),
          // re-show it now so the user sees their session preserved. The ResizeObserver
          // will set_bounds within ~50ms.
          await new Promise(r => setTimeout(r, 80))
          if (cancelled) return
          if (anchorRef.current) {
            const rect = anchorRef.current.getBoundingClientRect()
            try {
              await invoke('embedded_browser_show', {
                url,
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.max(100, Math.round(rect.width)),
                height: Math.max(100, Math.round(rect.height)),
              })
            } catch (err) {
              console.debug('[EmbeddedBrowser] auto-resume failed:', err)
            }
          }
        } else {
          // No webview yet. Auto-mount now so the agent's first navigate_to
          // lands inside the embedded webview (not chromiumoxide fallback).
          // The agent-facing flow is: agent calls navigate_to(url) →
          // startVisionStream flips rightPanelView='browser' → this panel
          // mounts → this effect auto-launches the webview → next status
          // poll in ensureEmbeddedReady returns exists=true → embedded path.
          if (anchorRef.current) {
            await new Promise(r => setTimeout(r, 80)) // let layout settle
            if (cancelled) return
            const rect = anchorRef.current.getBoundingClientRect()
            if (rect.width >= 100 && rect.height >= 100) {
              try {
                setLaunching(true)
                await invoke('embedded_browser_show', {
                  url: DEFAULT_HOME,
                  x: Math.round(rect.left),
                  y: Math.round(rect.top),
                  width: Math.round(rect.width),
                  height: Math.round(rect.height),
                })
                setBrowserLaunched(true)
                setCurrentUrl(DEFAULT_HOME)
                setUrlInput(DEFAULT_HOME)
                useVisionStore.getState().setActive(true)
              } catch (err) {
                console.debug('[EmbeddedBrowser] auto-mount failed:', err)
              } finally {
                setLaunching(false)
              }
            }
          }
        }
      } catch (err) {
        console.debug('[EmbeddedBrowser] status check failed:', err)
      }
    }
    void check()
    return () => { cancelled = true }
  }, [])

  // ─── Auto-clear action 2s after terminal state so the pill doesn't stick ─
  useEffect(() => {
    if (!currentAction || currentAction.status === 'running') return
    const timer = setTimeout(() => {
      useVisionStore.getState().setCurrentAction(null)
    }, 2000)
    return () => clearTimeout(timer)
  }, [currentAction])

  // FIX: react-hooks/set-state-in-effect — derive the effective collapsed
  // state at render time instead of setting state inside an effect. While
  // the agent is actively running an action we force the panel open so the
  // user sees the agent's progress; once it stops, we honor the user's
  // manual toggle (which is what they'd expect).
  const isActionRunning = currentAction?.status === 'running'
  const effectiveActionCollapsed = isActionRunning ? false : actionCollapsed

  // ─── Cleanup: hide webview when this panel unmounts ──────────────────────
  useEffect(() => {
    return () => {
      // Hide instead of destroy so user keeps their session if they switch back
      invoke('embedded_browser_hide').catch(() => {})
    }
  }, [])

  // ─── Launch ──────────────────────────────────────────────────────────────
  const launchAt = useCallback(async (url: string) => {
    if (!anchorRef.current) return
    const rect = anchorRef.current.getBoundingClientRect()
    setLaunching(true)
    setLaunchError(null)
    setIsLoading(true)
    try {
      await invoke('embedded_browser_show', {
        url,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
      setBrowserLaunched(true)
      setCurrentUrl(url)
      setUrlInput(url)
      useVisionStore.getState().setActive(true)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setLaunchError(msg)
    } finally {
      setLaunching(false)
      // give the webview a moment to start loading before clearing the spinner
      setTimeout(() => setIsLoading(false), 800)
    }
  }, [])

  const handleLaunchBrowser = useCallback(() => {
    void launchAt(DEFAULT_HOME)
  }, [launchAt])

  // ─── Navigation ──────────────────────────────────────────────────────────
  const handleNavigate = useCallback(async (rawUrl: string) => {
    let url = rawUrl.trim()
    if (!url) return
    // If it doesn't look like a URL, treat as a search query
    const looksLikeUrl = /^https?:\/\//i.test(url) || /^[\w-]+(\.[\w-]+)+/.test(url)
    if (!looksLikeUrl) {
      url = `https://www.google.com/search?q=${encodeURIComponent(url)}`
    } else if (!/^https?:\/\//i.test(url)) {
      url = `https://${url}`
    }

    setIsLoading(true)
    setCurrentUrl(url)
    setUrlInput(url)

    if (!browserLaunched) {
      await launchAt(url)
      return
    }
    try {
      await invoke('embedded_browser_navigate', { url })
    } catch (err) {
      console.error('[EmbeddedBrowser] navigate failed:', err)
    } finally {
      setTimeout(() => setIsLoading(false), 600)
    }
  }, [browserLaunched, launchAt])

  const handleBack = useCallback(async () => {
    // FIX: nav failures are best-effort (e.g. no history) — swallow so the UI
    // doesn't surface a confusing error when the user just hits "back" at the
    // start of a session.
    try { await invoke('embedded_browser_back') } catch { /* best-effort */ }
  }, [])
  const handleForward = useCallback(async () => {
    // FIX: nav failures are best-effort (e.g. no history) — swallow so the UI
    // doesn't surface a confusing error when the user just hits "forward" at
    // the start of a session.
    try { await invoke('embedded_browser_forward') } catch { /* best-effort */ }
  }, [])
  const handleRefresh = useCallback(async () => {
    setIsLoading(true)
    // FIX: refresh failures are non-fatal (e.g. page is mid-load) — the
    // spinner clears on the timeout below regardless.
    try { await invoke('embedded_browser_refresh') } catch { /* best-effort */ }
    setTimeout(() => setIsLoading(false), 400)
  }, [])

  // ─── Periodic URL sync (since the webview can navigate on its own) ───────
  useEffect(() => {
    if (!browserLaunched) return
    const t = setInterval(async () => {
      try {
        const u = await invoke<string>('embedded_browser_get_url')
        if (u && u !== currentUrl) {
          setCurrentUrl(u)
          setUrlInput(u)
        }
      } catch { /* ignore */ }
    }, 1500)
    return () => clearInterval(t)
  }, [browserLaunched, currentUrl])

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative flex flex-col rounded-lg transition-all duration-300 bg-[#050505]",
        "ring-1 ring-[#1c1e26]",
        isFullscreen ? "fixed inset-0 z-50 rounded-none" : "h-full w-full"
      )}
    >
      <PanelHeader
        isActive={isActive}
        url={currentUrl}
        pill={controlledByAgent && currentAction ? <AgentControllingPill action={currentAction} /> : null}
      />

      <NavBar
        url={urlInput}
        onChange={setUrlInput}
        onSubmit={() => handleNavigate(urlInput)}
        onBack={handleBack}
        onForward={handleForward}
        onRefresh={handleRefresh}
        busy={isLoading}
      />

      {/* Middle area: webview anchor + optional history drawer */}
      <div className="flex-1 flex min-h-0 relative">
        <div
          ref={anchorRef}
          className="flex-1 min-w-0 relative bg-[#0a0a0f]"
        >
          {!browserLaunched && (
            <div className="absolute inset-0 flex items-center justify-center">
              <div className="flex flex-col items-center gap-3 text-[#4b5563] max-w-sm px-6">
                <Globe className="size-12 opacity-50" />
                <div className="text-center">
                  <p className="text-[13px] font-medium text-slate-300">Embedded Browser Ready</p>
                  <p className="text-[11px] text-[#374151] mt-1">A real browser will mount in this panel — agent-controllable and user-navigable.</p>
                </div>
                <button
                  onClick={handleLaunchBrowser}
                  disabled={launching}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-md bg-blue-500/20 text-blue-300 border border-blue-500/30 text-[11px] font-medium hover:bg-blue-500/30 transition-colors disabled:opacity-50"
                >
                  {launching ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                  {launching ? 'Mounting browser...' : 'Mount browser here'}
                </button>
                {launchError && (
                  <p className="text-[10px] text-red-400 max-w-[280px] text-center leading-relaxed">{launchError}</p>
                )}
              </div>
            </div>
          )}

          {/* Loading bar at top */}
          <AnimatePresence>
            {isLoading && browserLaunched && (
              <motion.div
                initial={{ scaleX: 0 }}
                animate={{ scaleX: 1 }}
                exit={{ scaleX: 1, opacity: 0 }}
                transition={{ duration: 0.6 }}
                className="absolute top-0 left-0 right-0 h-0.5 bg-blue-400/80 origin-left z-10 pointer-events-none"
              />
            )}
          </AnimatePresence>
        </div>

        <HistoryDrawer
          actions={actionHistory}
          expanded={historyExpanded}
          onToggle={() => setHistoryExpanded(v => !v)}
        />
      </div>

      {/* Bottom action panel — pushes webview up when expanded */}
      <AnimatePresence>
        {currentAction && (
          <motion.div
            initial={{ height: 0 }}
            animate={{ height: 'auto' }}
            exit={{ height: 0 }}
            transition={{ duration: 0.18 }}
            className="overflow-hidden shrink-0"
          >
            <GUIAgentOperationPanel
              action={currentAction}
              collapsed={effectiveActionCollapsed}
              onToggleCollapsed={() => setActionCollapsed(v => !v)}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Bottom utility bar */}
      <div className="flex items-center justify-end gap-1 px-2 py-1 border-t border-[#1c1e26]/60 bg-[#0d1117]/90 shrink-0">
        <button
          onClick={() => setIsFullscreen(!isFullscreen)}
          className="p-1.5 rounded-md hover:bg-[#1a1b23] transition-colors"
          title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        >
          {isFullscreen ? <Minimize2 className="size-3 text-[#6b7280]" /> : <Maximize2 className="size-3 text-[#6b7280]" />}
        </button>
      </div>
    </div>
  )
})
