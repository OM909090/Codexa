import { swallow } from '@shared/swallow'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MotionConfig } from 'framer-motion'
import {
  LayoutDashboard,
  Code2,
  Send,
  Settings as SettingsIcon,
  Plus,
  PanelTop,
  Search as SearchIcon,
  Camera,
  Globe,
  Network,
  Blocks,
  Boxes,
  Clapperboard
} from 'lucide-react'
import type { SessionEntry } from '@shared/ipc'
import { codexa, hasBridge } from './lib/api'
import { viewFromHash, VIEW_TITLE, VIEW_WORKSPACE, WORKSPACE_VIEW, VIEW_EMBEDS_BROWSER, type ViewId } from './lib/routes'
import { parseSessionWorkspace, type WorkspaceId } from '@shared/types'
import { useSettings } from './hooks/useSettings'
import { useVoicePlayback } from './hooks/useVoicePlayback'
import { useBackgroundActivity } from './hooks/useBackgroundActivity'
import { useClipWatch } from './hooks/useClipWatch'
import { useBootGate } from './hooks/useBootGate'
import { TooltipProvider } from './components/Tooltip'
import { Titlebar } from './components/Titlebar'
import { Sidebar } from './components/Sidebar'
import { ToastContainer, pushToast } from './components/Toast'
import { CommandPalette, type Command } from './components/CommandPalette'
import { ApprovalProvider } from './hooks/useApprovals'
import { ImageViewer } from './components/ImageViewer'
import { Dashboard } from './views/Dashboard'
import { Settings } from './views/Settings'
import { CodeWorkspace } from './views/CodeWorkspace'
import { BrowserView } from './views/BrowserView'
import { TelegramView } from './views/TelegramView'
import { WhatsAppView } from './views/WhatsAppView'
import { KnowledgeView } from './views/KnowledgeView'
import { OrchestratorView } from './views/OrchestratorView'
import { MarketplaceView } from './views/MarketplaceView'
import { ContentStudioView } from './views/ContentStudioView'
import { BootOverlay } from './components/BootOverlay'
import './App.css'

export function App() {
  // Boot curtain: cover the app on launch until the backend is responsive and
  // the previous sessions have rehydrated from disk (shown across every view).
  const booting = useBootGate()
  const [view, setView] = useState<ViewId>(viewFromHash)
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('cdx.sidebar.collapsed') === '1')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [sessions, setSessions] = useState<SessionEntry[]>([])
  // Tool-approval state now lives in <ApprovalProvider> and renders INLINE in
  // the agent session (MessageList) instead of a screen-covering modal.
  // Latch: once the Code workspace is opened, keep it mounted for the session so
  // its state + running agent survive navigating away and back.
  const [codeMounted, setCodeMounted] = useState(view === 'code')
  const { settings } = useSettings()
  // Which window owns TTS playback. Exactly ONE window plays a clip: the island
  // plays when IT is the active surface (persistent pin, agent desktop-control,
  // or island voice mode); the main window plays otherwise. Computed from the
  // SAME signals the island uses so the two are strict complements — this is
  // what stops the doubled/echoing audio when both windows were subscribed.
  const [islandOwnsAudio, setIslandOwnsAudio] = useState(false)
  useEffect(() => {
    if (!hasBridge) return
    let mode = 'compact'
    let agentActive = false
    let continuous = false
    let island = false
    const recompute = (): void => setIslandOwnsAudio(mode === 'persistent' || agentActive || continuous || island)
    const subs = [
      codexa.onIslandState((s) => { mode = s.mode; recompute() }),
      codexa.onAgentControl((c) => { if (c.surface === 'desktop') { agentActive = c.active; recompute() } }),
      // The island owns audio for the ENTIRE hands-free session (welcome +
      // thinking + speaking), not just continuous listening — so the minimized
      // main window stays silent and never fights the island for the clip.
      codexa.onVoiceState((v) => { continuous = v.continuous === true; island = v.island === true; recompute() })
    ]
    return () => { for (const u of subs) u() }
  }, [])
  // Main window plays the reply UNLESS the island currently owns audio.
  useVoicePlayback(!islandOwnsAudio)
  // Surface background work (Swarm edits/commits, blocked sub-agents, MCP
  // changes, knowledge reindex) as toasts so nothing runs invisibly.
  useBackgroundActivity()
  // DEV-ONLY: enumerate per-view horizontal clipping (scrollWidth > clientWidth)
  // on resize so Task 8.2 fixes the specific offenders (no guess-fix). Fully
  // inert in production — the hook body is gated behind import.meta.env.DEV.
  useClipWatch(view)
  // Remembers the view we were on before the agent pulled us to the standalone
  // Browser view, so we can return there when it finishes.
  const prevViewRef = useRef<ViewId | null>(null)

  const navigate = useCallback((v: ViewId) => {
    setView(v)
    window.location.hash = `/${v}`
    // Keep the backend WorkspaceService in lock-step with the UI: when the
    // target view maps to a real workspace, tell the backend it's now active so
    // its per-workspace memory flush (onBeforeSwitch) + tool policy track what
    // the user is actually looking at. Best-effort — the backend rate-limits
    // switches (throws on rapid re-switch), which is a no-op we can ignore.
    const ws = VIEW_WORKSPACE[v]
    if (ws && hasBridge)
      void codexa
        .switchWorkspace(ws)
        .catch((err) => swallow(err, 'ui.switch_workspace_failed', { ws, via: 'nav' }))
  }, [])

  // Hash sync (back/forward). Also re-assert the backend active workspace on
  // hash-driven navigation (browser back/forward, deep links) so it doesn't
  // drift from the view when the user navigates WITHOUT going through navigate().
  useEffect(() => {
    const onHash = () => {
      const v = viewFromHash()
      setView(v)
      const ws = VIEW_WORKSPACE[v]
      if (ws && hasBridge)
        void codexa
          .switchWorkspace(ws)
          .catch((err) => swallow(err, 'ui.switch_workspace_failed', { ws, via: 'hash' }))
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // Seed the backend with the initial workspace on mount (the first view is set
  // from the hash before navigate() ever runs), and follow backend-initiated
  // switches — e.g. an incoming Telegram/WhatsApp message that activates its
  // workspace — by routing to the matching view so the UI reflects reality.
  useEffect(() => {
    if (!hasBridge) return
    const initial = VIEW_WORKSPACE[viewFromHash()]
    if (initial)
      void codexa
        .switchWorkspace(initial)
        .catch((err) => swallow(err, 'ui.switch_workspace_failed', { ws: initial, via: 'mount' }))
    return codexa.onWorkspaceActiveChanged((ws) => {
      const target = WORKSPACE_VIEW[ws]
      if (target) setView((cur) => (cur === target ? cur : target))
    })
  }, [])

  // Persist collapse state.
  useEffect(() => {
    localStorage.setItem('cdx.sidebar.collapsed', collapsed ? '1' : '0')
  }, [collapsed])

  // Latch the Code workspace as mounted the first time it's shown.
  useEffect(() => {
    if (view === 'code') setCodeMounted(true)
  }, [view])

  // Persist route/view changes to the main-process trace (closes the
  // renderer-never-logs gap). Every navigation — via navigate(), hash
  // back/forward, or a backend-initiated workspace switch — flows through
  // `view`, so this single effect captures them all. Fire-and-forget +
  // metadata-only (just the view id, never any content).
  useEffect(() => {
    if (!hasBridge) return
    // NOT routed through swallow(): this IS the log-forwarding path, so logging
    // its own failure would recurse back into the sink. The global
    // unhandledrejection backstop in clientLog.ts is the net here.
    // eslint-disable-next-line no-restricted-syntax -- SILENT-OK: logging the log path recurses
    void codexa.logClient('route', 'change', { view }).catch(() => undefined)
  }, [view])

  // Apply accent + reduced motion from settings.
  useEffect(() => {
    if (!settings) return
    const r = document.documentElement
    r.style.setProperty('--cdx-accent', settings.appearance.accent)
    r.classList.toggle('cdx-reduced-motion', settings.appearance.reducedMotion)
  }, [settings])

  // Load sessions for sidebar; refresh on creation.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const refresh = () => codexa.listSessions(50).then((s) => alive && setSessions(s))
    void refresh()
    const unsub = codexa.onSessionCreated(() => void refresh())
    return () => {
      alive = false
      unsub()
    }
  }, [])

  // (Tool-approval subscription + resolution now live in <ApprovalProvider>.)

  // Warn once if optional native tools (ffmpeg/xdotool/wmctrl/imagemagick) that
  // power voice + desktop control are missing.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onDepCheckResult((r) => {
      if (r.missing.length) {
        pushToast(`Missing tools for voice/desktop: ${r.missing.join(', ')}`, 'error', 8000)
      }
    })
  }, [])

  // Voice-pipeline health notices. Emitted (deduped) by the engine when a
  // silent-failure path is taken — e.g. KittenTTS is unavailable so the reply
  // would be silent on Linux Electron. Surfacing this is the difference between
  // "the island lied to me about speaking" and "install KittenTTS to hear me".
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onVoiceNotice((n) => {
      const body = n.hint ? `${n.message}\n${n.hint}` : n.message
      // Setup/health notices linger (they need action); lifecycle/info notices
      // (e.g. "Voice stopped.") are transient confirmations, so keep them brief.
      const duration = n.level === 'error' ? 10_000 : n.reason === 'lifecycle' ? 3_500 : 10_000
      pushToast(body, n.level === 'error' ? 'error' : 'info', duration)
    })
  }, [])

  // Inter-agent network notifications: surface when a relayed exchange resolves,
  // so cross-agent traffic (e.g. "assistant → whatsapp: Sent to John") is never
  // silent. The dedicated network panel shows the full trail; this is the toast.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentComm((r) => {
      const clip = (s: string): string => (s.length > 90 ? `${s.slice(0, 89)}…` : s)
      if (r.status === 'responded') {
        pushToast(`${r.fromWorkspace} → ${r.toWorkspace}: ${clip(r.response ?? 'done')}`, 'info', 6_000)
      } else if (r.status === 'failed' || r.status === 'timeout' || r.status === 'declined') {
        pushToast(`${r.fromWorkspace} → ${r.toWorkspace} ${r.status}: ${clip(r.error ?? '')}`.trim(), 'error', 8_000)
      }
    })
  }, [])

  // When the agent opens the embedded browser, surface it. Only the Dashboard
  // (assistant) embeds its OWN browser pane (see Dashboard's cdx-dash__browser
  // section), so don't yank the user to the standalone Browser view for it. All
  // other views — INCLUDING Code, which has no embedded pane — must navigate to
  // the standalone Browser view, otherwise the native WebContentsView is shown
  // with no host component to position it or draw its toolbar (a chrome-less box
  // floating over the app). Navigate back where we came from when the agent is done.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAgentControl((c) => {
      if (c.surface !== 'browser') return
      const embedsBrowser = VIEW_EMBEDS_BROWSER.has(view)
      if (c.active) {
        if (!embedsBrowser && view !== 'browser') {
          prevViewRef.current = view
          navigate('browser')
        }
      } else if (prevViewRef.current) {
        navigate(prevViewRef.current)
        prevViewRef.current = null
      }
    })
  }, [navigate, view])

  // Global keyboard shortcuts.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((v) => !v)
      } else if (mod && e.key === ',') {
        e.preventDefault()
        navigate('settings')
      } else if (mod && e.key === '1') {
        e.preventDefault()
        navigate('dashboard')
      } else if (mod && e.key === '2') {
        e.preventDefault()
        navigate('code')
      } else if (mod && e.key === '3') {
        e.preventDefault()
        navigate('browser')
      } else if (mod && e.key === '4') {
        e.preventDefault()
        navigate('telegram')
      } else if (mod && e.key === '5') {
        e.preventDefault()
        navigate('whatsapp')
      } else if (mod && e.key === '6') {
        e.preventDefault()
        navigate('knowledge')
      } else if (mod && e.key === '7') {
        e.preventDefault()
        navigate('orchestrator')
      } else if (mod && e.key === '8') {
        e.preventDefault()
        navigate('studio')
      } else if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        void newTask()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate])

  const restoreSession = useCallback((id: string) => {
    if (!hasBridge) return
    // Route to the session's workspace view so its history renders there.
    const ws = parseSessionWorkspace(id)
    const target: Record<WorkspaceId, ViewId> = { assistant: 'dashboard', code: 'code', studio: 'studio', telegram: 'telegram', whatsapp: 'whatsapp' }
    navigate(target[ws])
    void codexa.restoreSession(id)
  }, [navigate])

  const deleteSession = useCallback((id: string) => {
    if (!hasBridge) return
    // Confirm — deletion is irreversible for the transcript (the knowledge graph
    // keeps what was learned; the backend maps it into the KB before removing).
    const ok = window.confirm(
      'Delete this session?\n\nIts content is saved to the knowledge graph first, then the transcript is permanently removed.'
    )
    if (!ok) return
    void codexa
      .deleteSession(id)
      .then(() => codexa.listSessions(50).then((s) => setSessions(s)))
      .catch(() => pushToast('Failed to delete session', 'error'))
  }, [])

  const newTask = useCallback(async () => {
    navigate('dashboard')
    if (!hasBridge) return
    const ws = VIEW_WORKSPACE.dashboard ?? 'assistant'
    try {
      await codexa.startNewSession(ws)
    } catch {
      pushToast('Failed to start a new session', 'error')
    }
  }, [navigate])

  const sendFreeText = useCallback(
    (text: string) => {
      if (!hasBridge) return
      const ws = VIEW_WORKSPACE[view]
      const p = ws ? codexa.sendTaskToWorkspace(ws, text) : codexa.sendTask(text)
      void p.catch(() => pushToast('Failed to send', 'error'))
    },
    [view]
  )

  const commands = useMemo<Command[]>(
    () => [
      { id: 'go-dashboard', label: 'Go to Dashboard', category: 'navigation', icon: LayoutDashboard, shortcut: '⌘1', action: () => navigate('dashboard') },
      { id: 'go-code', label: 'Go to Code', category: 'navigation', icon: Code2, shortcut: '⌘2', action: () => navigate('code') },
      { id: 'go-browser', label: 'Go to Browser', category: 'navigation', icon: Globe, shortcut: '⌘3', action: () => navigate('browser') },
      { id: 'go-telegram', label: 'Go to Telegram', category: 'navigation', icon: Send, shortcut: '⌘4', action: () => navigate('telegram') },
      { id: 'go-knowledge', label: 'Go to Knowledge', category: 'navigation', icon: Network, shortcut: '⌘6', action: () => navigate('knowledge') },
      { id: 'go-orchestrator', label: 'Go to Swarm', category: 'navigation', icon: Boxes, shortcut: '⌘7', action: () => navigate('orchestrator') },
      { id: 'go-studio', label: 'Go to Content Studio', category: 'navigation', icon: Clapperboard, shortcut: '⌘8', action: () => navigate('studio') },
      { id: 'go-marketplace', label: 'Go to Marketplace', category: 'navigation', icon: Blocks, action: () => navigate('marketplace') },
      { id: 'go-settings', label: 'Go to Settings', category: 'navigation', icon: SettingsIcon, shortcut: '⌘,', action: () => navigate('settings') },
      { id: 'new-task', label: 'New Task', category: 'actions', icon: Plus, shortcut: '⌘N', action: () => void newTask() },
      { id: 'island', label: 'Minimize to Island', category: 'actions', icon: PanelTop, action: () => void codexa.windowControl('to-island') },
      { id: 'screenshot', label: 'Take a screenshot', category: 'tools', icon: Camera, keywords: ['capture', 'screen'], action: () => sendFreeText('Take a screenshot of my desktop') },
      { id: 'websearch', label: 'Search the web', category: 'tools', icon: Globe, keywords: ['browse'], action: () => sendFreeText('Search the web for ') },
      { id: 'find-sessions', label: 'Search sessions', category: 'navigation', icon: SearchIcon, action: () => navigate('dashboard') }
    ],
    [navigate, newTask, sendFreeText]
  )

  return (
    <TooltipProvider>
      <ApprovalProvider>
      <MotionConfig reducedMotion="user">
      <a className="cdx-skip-link" href="#main">
        Skip to content
      </a>
      <div className="cdx-app">
        <Titlebar title={VIEW_TITLE[view]} onOpenPalette={() => setPaletteOpen(true)} />
        <Sidebar
          view={view}
          collapsed={collapsed}
          sessions={sessions}
          onNavigate={navigate}
          onToggleCollapse={() => setCollapsed((v) => !v)}
          onNewTask={() => void newTask()}
          onOpenSearch={() => setPaletteOpen(true)}
          onRestoreSession={restoreSession}
          onDeleteSession={deleteSession}
          onOpenIsland={() => void codexa.windowControl('to-island')}
        />
        <main id="main" className="cdx-app__view">
          {view === 'dashboard' && <Dashboard />}
          {/* The Code workspace holds heavy, stateful context (file tree, open
              editors, terminal, the live agent stream). Unmounting it on every
              workspace switch destroyed all of that and dropped the running
              agent's UI. Once visited, keep it MOUNTED and just toggle
              visibility so switching away and back preserves everything and the
              agent keeps streaming in the background. */}
          {codeMounted && (
            <div className="cdx-view-holder" style={{ display: view === 'code' ? 'contents' : 'none' }} aria-hidden={view !== 'code'}>
              <CodeWorkspace />
            </div>
          )}
          {view === 'studio' && <ContentStudioView />}
          {view === 'browser' && <BrowserView />}
          {view === 'telegram' && <TelegramView />}
          {view === 'whatsapp' && <WhatsAppView />}
          {view === 'knowledge' && <KnowledgeView />}
          {view === 'orchestrator' && <OrchestratorView />}
          {view === 'marketplace' && <MarketplaceView />}
          {view === 'settings' && <Settings />}
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={commands}
        onFreeText={sendFreeText}
      />
      <ImageViewer />
      <ToastContainer />
      <BootOverlay show={booting} />
      </MotionConfig>
      </ApprovalProvider>
    </TooltipProvider>
  )
}
