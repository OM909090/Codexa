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
  MessageCircle,
  Activity,
  HelpCircle
} from 'lucide-react'
import type { SessionEntry } from '@shared/ipc'
import { codexa, hasBridge } from './lib/api'
import { errorText } from './lib/format'
import { composerSeed } from './lib/composerSeed'
import { viewFromHash, isViewId, VIEW_TITLE, VIEW_WORKSPACE, WORKSPACE_VIEW, VIEW_EMBEDS_BROWSER, type ViewId } from './lib/routes'
import { parseSessionWorkspace, type WorkspaceId } from '@shared/types'
import { applyThemePreference, resolveTheme, safeAccent } from './lib/theme'
import { useVoicePlayback } from './hooks/useVoicePlayback'
import { useBackgroundActivity } from './hooks/useBackgroundActivity'
import { useClipWatch } from './hooks/useClipWatch'
import { useBootGate } from './hooks/useBootGate'
// Pre-existing gap, fixed while wiring shortcut remapping (which needs live
// settings here): App used useSettings() but never imported it, so the file
// did not compile. No build/typecheck has ever been run on this copy, which
// is how it slipped through.
import { useSettings } from './hooks/useSettings'
import { TooltipProvider } from './components/Tooltip'
import { Titlebar } from './components/Titlebar'
import { Sidebar } from './components/Sidebar'
import { ToastContainer, pushToast } from './components/Toast'
import { CommandPalette, type Command } from './components/CommandPalette'
import { ApprovalProvider } from './hooks/useApprovals'
import { ImageViewer } from './components/ImageViewer'
import { AskModal } from './components/AskModal'
import { Modal } from './components/Modal'
import { Button } from './components/Button'
import { displayTitle, mergeBackendMeta, SESSION_META_CHANGED_EVENT, useSessionMeta } from './lib/sessionMeta'
import { focusSessionSearch } from './lib/sessionSearch'
import { effectiveShortcut, formatShortcutById, isEditableTarget } from './lib/shortcuts'
import { HelpModal } from './components/HelpModal'
import { Dashboard } from './views/Dashboard'
import { Settings } from './views/Settings'
import { CodeWorkspace } from './views/CodeWorkspace'
import { BrowserView } from './views/BrowserView'
import { TelegramView } from './views/TelegramView'
import { WhatsAppView } from './views/WhatsAppView'
import { KnowledgeView } from './views/KnowledgeView'
import { MarketplaceView } from './views/MarketplaceView'
import { ControlRoomView } from './views/ControlRoomView'
import { BootOverlay } from './components/BootOverlay'
import { UpdateBanner } from './components/UpdateBanner'
import { ConfirmDialogHost } from './components/ConfirmDialogHost'
import { safeGetItem, safeSetItem } from './lib/safeStorage'
import './App.css'

/**
 * Workspace views kept MOUNTED once visited (visibility toggled, never
 * unmounted) so their agent stream + running/thinking indicator, embedded
 * browser, and local view state survive switching away and back —
 * the agent keeps streaming into a LIVE view instead of one torn down on switch
 * (which reset the indicator to idle and wiped state). Generalizes the former
 * code-only latch. Transient views (browser/knowledge/marketplace/settings) are
 * still mounted on demand — they hold no live agent stream to preserve.
 */
const PERSISTENT_VIEWS: readonly ViewId[] = ['dashboard', 'code', 'telegram', 'whatsapp']

// The view to boot into. An explicit hash (a deep link, or an in-app reload that
// preserved the URL) always wins; on a COLD boot the URL carries no hash, so we
// fall back to the last view we persisted — this is what makes a restart resume
// on the workspace the user left off instead of always landing on the dashboard.
const LAST_VIEW_KEY = 'cdx.view'
function initialView(): ViewId {
  if (typeof window !== 'undefined' && window.location.hash) return viewFromHash()
  const saved = safeGetItem(LAST_VIEW_KEY)
  return saved && isViewId(saved) ? saved : 'dashboard'
}

export function App() {
  // Boot curtain: cover the app on launch until the backend is responsive and
  // the previous sessions have rehydrated from disk (shown across every view).
  const booting = useBootGate()
  const [view, setView] = useState<ViewId>(initialView)
  const [collapsed, setCollapsed] = useState(() => safeGetItem('cdx.sidebar.collapsed') === '1')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [sessions, setSessions] = useState<SessionEntry[]>([])
  // Local-only session metadata (pin/archive/rename) — single owner; passed
  // down to Sidebar and Dashboard so both lists agree (see sessionMeta.ts).
  const [sessionMeta, updateSessionMeta] = useSessionMeta()
  // Delete confirmation (shared Modal) — replaces the old window.confirm().
  const [pendingDelete, setPendingDelete] = useState<SessionEntry | null>(null)
  // Tool-approval state now lives in <ApprovalProvider> and renders INLINE in
  // the agent session (MessageList) instead of a screen-covering modal.
  // Keep each PERSISTENT workspace view mounted once visited (see
  // PERSISTENT_VIEWS): switching away toggles visibility instead of unmounting,
  // so the running agent, its thinking/working indicator, the embedded
  // browser, and view state all survive the switch.
  const [mountedViews, setMountedViews] = useState<Set<ViewId>>(() => new Set<ViewId>([view]))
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
    let continuous = false
    let island = false
    const recompute = (): void => setIslandOwnsAudio(mode === 'persistent' || continuous || island)
    const subs = [
      codexa.onIslandState((s) => { mode = s.mode; recompute() }),
      // The island owns audio for the ENTIRE hands-free session (welcome +
      // thinking + speaking), not just continuous listening — so the minimized
      // main window stays silent and never fights the island for the clip.
      codexa.onVoiceState((v) => { continuous = v.continuous === true; island = v.island === true; recompute() })
    ]
    return () => { for (const u of subs) u() }
  }, [])
  // Main window plays the reply UNLESS the island currently owns audio.
  useVoicePlayback(!islandOwnsAudio)
  // Surface background work (a blocked delegated task, MCP changes,
  // knowledge reindex) as toasts so nothing runs invisibly.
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
    const initial = VIEW_WORKSPACE[initialView()]
    if (initial)
      void codexa
        .switchWorkspace(initial)
        .catch((err) => swallow(err, 'ui.switch_workspace_failed', { ws: initial, via: 'mount' }))
    return codexa.onWorkspaceActiveChanged((ws) => {
      const target = WORKSPACE_VIEW[ws]
      if (target) setView((cur) => (cur === target ? cur : target))
    })
  }, [])

  // Auto-collapse the global Codexa sidebar when entering the Code IDE so
  // 100% of viewport width goes to code and agent, and restore it on exit.
  // This used to be split across App (collapse on entry) and Sidebar
  // (restore on exit): child effects run before parent effects, so the two
  // halves were order-dependent and could double-toggle. It now lives here,
  // in the single owner of `collapsed`. Entering Code remembers whether the
  // sidebar was expanded; leaving Code re-expands it only if this effect
  // collapsed it and the user has not since expanded it manually (a manual
  // expand inside Code sets collapsed=false, so the exit branch no-ops).
  // The prev-view ref makes each transition fire exactly once, so StrictMode's
  // double effect invocation cannot double-toggle. It starts null so a cold
  // boot that resumes on Code still auto-collapses, as before.
  const prevSidebarViewRef = useRef<ViewId | null>(null)
  const codeAutoCollapsedRef = useRef(false)
  useEffect(() => {
    const prev = prevSidebarViewRef.current
    if (view === 'code' && prev !== 'code') {
      codeAutoCollapsedRef.current = !collapsed
      if (!collapsed) setCollapsed(true)
    } else if (view !== 'code' && prev === 'code') {
      if (codeAutoCollapsedRef.current && collapsed) setCollapsed(false)
      codeAutoCollapsedRef.current = false
    }
    prevSidebarViewRef.current = view
  }, [view, collapsed])

  // Persist collapse state.
  useEffect(() => {
    safeSetItem('cdx.sidebar.collapsed', collapsed ? '1' : '0')
  }, [collapsed])

  // Persist the active view so a cold boot resumes here (see initialView).
  useEffect(() => {
    safeSetItem(LAST_VIEW_KEY, view)
  }, [view])

  // Latch each persistent view as mounted the first time it's shown.
  useEffect(() => {
    setMountedViews((m) => (m.has(view) ? m : new Set(m).add(view)))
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

  // Apply theme + accent + reduced motion from settings. The theme is also
  // mirrored to localStorage (lib/theme.ts) so main.tsx can apply it before
  // settings load on the next boot, avoiding a dark flash for Light users.
  useEffect(() => {
    if (!settings) return
    const r = document.documentElement
    const theme = applyThemePreference(settings.appearance.theme ?? 'dark')
    // VALIDATE the accent before it becomes a CSS value. `setProperty` refuses a
    // value containing `;`, so this is not a stylesheet-injection hole — but the
    // setting is a free-form `z.string()`, and an unvalidated custom property is
    // still interpolated into every `var(--cdx-accent)` site. A value like
    // `url(https://tracker/x)` or an `image-set(...)` would be honoured by the
    // properties that accept an image, turning a colour preference into an
    // outbound request. An accent is six hex digits; anything else falls back.
    r.style.setProperty('--cdx-accent', safeAccent(settings.appearance.accent, theme))
    r.classList.toggle('cdx-reduced-motion', settings.appearance.reducedMotion)
  }, [settings])

  // 'System' theme follows the OS: re-resolve (and re-apply the accent,
  // which is theme-aware for the default) when prefers-color-scheme flips.
  useEffect(() => {
    if (!settings || settings.appearance.theme !== 'system') return
    const mq = window.matchMedia('(prefers-color-scheme: light)')
    const onChange = (): void => {
      const theme = resolveTheme('system')
      document.documentElement.dataset.theme = theme
      document.documentElement.style.setProperty(
        '--cdx-accent',
        safeAccent(settings.appearance.accent, theme)
      )
    }
    mq.addEventListener('change', onChange)
    // Apply once in case the OS changed between the settings effect and here.
    onChange()
    return () => mq.removeEventListener('change', onChange)
  }, [settings])

  // Load sessions for sidebar; refresh on creation.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    // 200, not 50: the sidebar is the main session list, and the Dashboard
    // can load more from disk on demand — the sidebar should not silently
    // drop everything past the 50 most recent.
    const refresh = () =>
      codexa
        .listSessions(200)
        .then((s) => {
          if (alive) setSessions(s)
        })
        .catch((err) => swallow(err, 'ui.list_sessions_failed'))
    void refresh()
    const unsubCreated = codexa.onSessionCreated(() => { void refresh() })
    // Refresh on ANY deletion (this window, another window, or a backend cascade
    // like deleting a master that removes its child sessions), so the sidebar
    // never shows a session that no longer exists.
    const unsubDeleted = codexa.onSessionDeleted(() => { void refresh() })
    // Refresh when a session's durable metadata changed (a rename/pin/archive
    // landed in the backend via useSessionMeta): the merged view below gives
    // backend fields precedence, so the list must re-fetch to show them.
    const onMetaChanged = () => { void refresh() }
    window.addEventListener(SESSION_META_CHANGED_EVENT, onMetaChanged)
    return () => {
      alive = false
      unsubCreated()
      unsubDeleted()
      window.removeEventListener(SESSION_META_CHANGED_EVENT, onMetaChanged)
    }
  }, [])

  // Durable backend metadata (schema v42) overlaid onto the local fallback
  // map, so the sidebar shows renames/pins made anywhere — this is the map
  // both lists read (see sessionMeta.ts).
  const effectiveSessionMeta = useMemo(
    () => mergeBackendMeta(sessions, sessionMeta),
    [sessions, sessionMeta]
  )

  // (Tool-approval subscription + resolution now live in <ApprovalProvider>.)

  // Warn once if any probed optional native dependency is missing.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onDepCheckResult((r) => {
      if (r.missing.length) {
        pushToast(`Missing optional native tools: ${r.missing.join(', ')}`, 'error', 8000)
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

  // Global keyboard shortcuts. All definitions live in lib/shortcuts.ts —
  // the Help view reads the same list, so what is shown is what works.
  // Shortcuts must NOT fire while typing in an input, textarea, or
  // contentEditable element, except the palette toggle, which is the way to
  // get out of a text field into the palette. The palette binding is
  // REMAPPABLE (settings.shortcuts.palette, default Ctrl/Cmd+K): the toggle
  // and its typing-guard exemption both follow the remapped key, not 'k'.
  // Escape is not handled here: each dialog/palette/drawer closes itself on Escape.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()
      // The effective palette binding: the stored remap when one exists, else
      // the built-in Ctrl/Cmd+K. An empty key disables the shortcut (no key
      // ever equals ''), so the guard below falls back to blocking while typing.
      const palette = effectiveShortcut('palette', settings?.shortcuts)
      const palettePressed =
        palette.key !== '' && (palette.mod ? mod : !mod) && key === palette.key
      if (isEditableTarget(e.target) && !palettePressed) return
      if (palettePressed) {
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
      } else if (mod && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        void newTask().catch((err) => pushToast(`Failed to start a new session: ${errorText(err, 'unknown error')}`, 'error'))
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
    // The palette binding primitives are deps (not the whole settings object,
    // whose identity changes on every save): the listener must re-register
    // when the remap changes, or the closure keeps the first-loaded binding.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate, settings?.shortcuts?.palette?.key, settings?.shortcuts?.palette?.mod])
  // Views (e.g. the Code workspace's activity rail) can request Settings
  // without importing the router — one global event, handled here.
  useEffect(() => {
    const onGotoSettings = (): void => navigate('settings')
    window.addEventListener('codexa:goto-settings', onGotoSettings)
    return () => window.removeEventListener('codexa:goto-settings', onGotoSettings)
  }, [navigate])

  const restoreSession = useCallback((id: string) => {
    if (!hasBridge) return
    // Route to the session's workspace view so its history renders there. An id
    // whose workspace cannot be parsed is NOT assumed to be the owner's
    // dashboard — we stay on the current view and let the restore surface its
    // own error, rather than navigating somewhere the session does not belong.
    const ws = parseSessionWorkspace(id)
    const target: Record<WorkspaceId, ViewId> = { assistant: 'dashboard', code: 'code', telegram: 'telegram', whatsapp: 'whatsapp' }
    if (ws) navigate(target[ws])
    codexa
      .restoreSession(id)
      .catch((err) => pushToast(`Couldn't open that session: ${errorText(err, 'restore failed')}`, 'error'))
  }, [navigate])

  const deleteSession = useCallback((id: string) => {
    if (!hasBridge) return
    // Confirm in the shared Modal (not window.confirm): the modal says what
    // will be deleted, and deletion is irreversible for the transcript (the
    // knowledge graph keeps what was learned; the backend maps it into the
    // KB before removing). The actual delete runs from the modal's confirm.
    const entry = sessions.find((s) => s.id === id)
    setPendingDelete(entry ?? { id, title: id, workspace: 'assistant', createdAt: 0 })
  }, [sessions])

  const confirmDeleteSession = useCallback(() => {
    if (!pendingDelete || !hasBridge) return
    const id = pendingDelete.id
    setPendingDelete(null)
    void codexa
      .deleteSession(id)
      .then(() => codexa.listSessions(200).then((s) => setSessions(s)))
      .catch(() => pushToast('Failed to delete session', 'error'))
  }, [pendingDelete])

  // ⌘N held down (key repeat) or a double click used to create one empty
  // session per event; one request at a time.
  const newTaskInFlight = useRef(false)
  const newTask = useCallback(async () => {
    navigate('dashboard')
    if (!hasBridge || newTaskInFlight.current) return
    newTaskInFlight.current = true
    const ws = VIEW_WORKSPACE.dashboard ?? 'assistant'
    try {
      await codexa.startNewSession(ws)
    } catch (err) {
      pushToast(`Failed to start a new session: ${errorText(err, 'unknown error')}`, 'error')
    } finally {
      newTaskInFlight.current = false
    }
  }, [navigate])

  const sendFreeText = useCallback(
    (text: string) => {
      if (!hasBridge) return
      const ws = VIEW_WORKSPACE[view]
      // A view with no agent of its own (Settings, Knowledge, …) sends to the
      // assistant — so go where the answer will appear instead of leaving the
      // user on a page that never shows it.
      if (!ws) navigate('dashboard')
      const p = ws ? codexa.sendTaskToWorkspace(ws, text) : codexa.sendTask(text)
      void p.catch((err) => pushToast(`Failed to send: ${errorText(err, 'unknown error')}`, 'error'))
    },
    [view, navigate]
  )

  // "Search the web": open a composer with the request STARTED rather than
  // sending the half-sentence "Search the web for " to the agent as a task.
  const startWebSearch = useCallback(() => {
    const ws = VIEW_WORKSPACE[view]
    // Views whose workspace has a composer; everything else goes to the dashboard.
    const target: WorkspaceId = ws === 'code' || ws === 'telegram' ? ws : 'assistant'
    if (target === 'assistant') navigate('dashboard')
    // After the navigation has rendered, so a freshly mounted composer is
    // already subscribed when the seed arrives.
    window.setTimeout(() => composerSeed.emit({ workspace: target, text: 'Search the web for ' }), 0)
  }, [view, navigate])

  // The session each workspace's view is showing (created there, or restored
  // into it), so the sidebar can mark the one belonging to the current view.
  const [shownSessions, setShownSessions] = useState<Partial<Record<WorkspaceId, string>>>({})
  useEffect(() => {
    if (!hasBridge) return
    const show = (id: string): void => {
      const ws = parseSessionWorkspace(id)
      if (ws) setShownSessions((prev) => (prev[ws] === id ? prev : { ...prev, [ws]: id }))
    }
    const subs = [
      codexa.onSessionCreated(show),
      codexa.onSessionHistory((id) => show(id)),
      codexa.onSessionDeleted((id) =>
        setShownSessions((prev) => {
          const ws = (Object.keys(prev) as WorkspaceId[]).find((k) => prev[k] === id)
          if (!ws) return prev
          const next = { ...prev }
          delete next[ws]
          return next
        })
      )
    ]
    return () => {
      for (const u of subs) u()
    }
  }, [])
  const viewWorkspace = VIEW_WORKSPACE[view]
  const activeSessionId = viewWorkspace ? (shownSessions[viewWorkspace] ?? null) : null

  const commands = useMemo<Command[]>(
    () => [
      { id: 'go-dashboard', label: 'Go to Dashboard', category: 'navigation', icon: LayoutDashboard, shortcut: formatShortcutById('dashboard'), action: () => navigate('dashboard') },
      { id: 'go-code', label: 'Go to Code', category: 'navigation', icon: Code2, shortcut: formatShortcutById('code'), action: () => navigate('code') },
      { id: 'go-browser', label: 'Go to Browser', category: 'navigation', icon: Globe, shortcut: formatShortcutById('browser'), action: () => navigate('browser') },
      { id: 'go-telegram', label: 'Go to Telegram', category: 'navigation', icon: Send, shortcut: formatShortcutById('telegram'), action: () => navigate('telegram') },
      { id: 'go-whatsapp', label: 'Go to WhatsApp', category: 'navigation', icon: MessageCircle, shortcut: formatShortcutById('whatsapp'), action: () => navigate('whatsapp') },
      { id: 'go-knowledge', label: 'Go to Knowledge', category: 'navigation', icon: Network, shortcut: formatShortcutById('knowledge'), action: () => navigate('knowledge') },
      { id: 'go-controlroom', label: 'Go to Control Room', category: 'navigation', icon: Activity, action: () => navigate('controlroom') },
      { id: 'go-marketplace', label: 'Go to Marketplace', category: 'navigation', icon: Blocks, action: () => navigate('marketplace') },
      { id: 'go-settings', label: 'Go to Settings', category: 'navigation', icon: SettingsIcon, shortcut: formatShortcutById('settings'), action: () => navigate('settings') },
      { id: 'new-task', label: 'New Task', category: 'actions', icon: Plus, shortcut: formatShortcutById('new-task'), action: () => { void newTask().catch((err) => pushToast(`Failed to start a new session: ${errorText(err, 'unknown error')}`, 'error')) } },
      { id: 'help', label: 'View keyboard shortcuts', description: 'Open Help', category: 'settings', icon: HelpCircle, keywords: ['help', 'shortcuts', 'keys', 'keyboard'], action: () => setHelpOpen(true) },
      { id: 'island', label: 'Minimize to Island', category: 'actions', icon: PanelTop, action: () => { void codexa.windowControl('to-island').catch((err) => pushToast(`Couldn't open Island: ${errorText(err, 'window control failed')}`, 'error')) } },
      { id: 'screenshot', label: 'Take a screenshot', category: 'tools', icon: Camera, keywords: ['capture', 'screen'], action: () => sendFreeText('Take a screenshot of my desktop') },
      { id: 'websearch', label: 'Search the web', category: 'tools', icon: Globe, keywords: ['browse'], action: startWebSearch },
      { id: 'find-sessions', label: 'Search sessions', category: 'navigation', icon: SearchIcon, keywords: ['sessions', 'history', 'find'], action: () => {
        navigate('dashboard')
        // Actually focus the search input (and run the query) — the old
        // command only navigated to the Dashboard and left the user to find
        // the search box in the right rail themselves.
        window.setTimeout(() => focusSessionSearch(), 60)
      } }
    ],
    [navigate, newTask, sendFreeText, startWebSearch]
  )

  return (
    <TooltipProvider>
      <ApprovalProvider>
      {/* The in-app "Reduced motion" setting forces it for framer-motion too —
          'user' alone only followed the OS preference, so the toggle stopped
          CSS animations but every motion.* entrance/transition kept playing. */}
      <MotionConfig reducedMotion={settings?.appearance.reducedMotion ? 'always' : 'user'}>
      <a className="cdx-skip-link" href="#main">
        Skip to content
      </a>
      <div className="cdx-app">
        <Titlebar title={VIEW_TITLE[view]} onOpenPalette={() => setPaletteOpen(true)} />
        <Sidebar
          view={view}
          collapsed={collapsed}
          sessions={sessions}
          activeSessionId={activeSessionId}
          sessionMeta={effectiveSessionMeta}
          onNavigate={navigate}
          onToggleCollapse={() => setCollapsed((v) => !v)}
          onNewTask={() => { void newTask().catch((err) => pushToast(`Failed to start a new session: ${errorText(err, 'unknown error')}`, 'error')) }}
          onOpenHelp={() => setHelpOpen(true)}
          onRestoreSession={restoreSession}
          onDeleteSession={deleteSession}
          onOpenIsland={() => { void codexa.windowControl('to-island').catch((err) => pushToast(`Couldn't open Island: ${errorText(err, 'window control failed')}`, 'error')) }}
        />
        <main id="main" className="cdx-app__view">
          {/* Persistent workspace views: mounted once visited, visibility
              toggled (display:contents when active, none when hidden) so the live
              agent stream + running/thinking indicator and the embedded
              browser all survive a workspace switch instead of being
              torn down (which reset the indicator to idle and wiped state).
              Their embedded native browsers collapse to 0×0 bounds while hidden
              via the BrowserView ResizeObserver, exactly as the code view already
              did. */}
          {PERSISTENT_VIEWS.map((v) =>
            mountedViews.has(v) ? (
              <div
                key={v}
                className="cdx-view-holder"
                style={{ display: view === v ? 'contents' : 'none' }}
                aria-hidden={view !== v}
              >
                {v === 'dashboard' && <Dashboard sessionMeta={effectiveSessionMeta} onSessionMetaChange={updateSessionMeta} />}
                {v === 'code' && <CodeWorkspace />}
                {v === 'telegram' && <TelegramView />}
                {v === 'whatsapp' && <WhatsAppView />}
              </div>
            ) : null
          )}
          {/* Transient views: no live agent stream to preserve, mounted on demand. */}
          {view === 'browser' && <BrowserView />}
          {view === 'knowledge' && <KnowledgeView onRestoreSession={restoreSession} />}
          {view === 'marketplace' && <MarketplaceView />}
          {view === 'controlroom' && <ControlRoomView />}
          {view === 'settings' && <Settings />}
        </main>
      </div>

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={commands}
        onFreeText={sendFreeText}
      />
      <HelpModal open={helpOpen} onClose={() => setHelpOpen(false)} paletteBinding={settings?.shortcuts?.palette} />
      <Modal
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        title="Delete session?"
        description={
          pendingDelete
            ? `Delete “${displayTitle(pendingDelete, effectiveSessionMeta)}”? Its content is saved to the knowledge graph first, then the transcript is permanently removed.`
            : undefined
        }
        footer={
          <>
            <Button variant="ghost" size="sm" onClick={() => setPendingDelete(null)}>
              Cancel
            </Button>
            <Button variant="danger" size="sm" onClick={confirmDeleteSession}>
              Delete session
            </Button>
          </>
        }
      >
        <p>This cannot be undone.</p>
      </Modal>
      <ImageViewer />
      <ToastContainer />
      <ConfirmDialogHost />
      <AskModal />
      <UpdateBanner />
      <BootOverlay show={booting} />
      </MotionConfig>
      </ApprovalProvider>
    </TooltipProvider>
  )
}
