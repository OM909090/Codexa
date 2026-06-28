import { useEffect, useState, useCallback, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import type { ToolApprovalRequest } from '@shared/ipc'
import { Chevron } from './icons'
import { Sidebar, type ProjectGroup } from './Sidebar'
import { Dashboard } from './Dashboard'
import type { ModelOption, LocationOption } from './EmptyState'
import { Settings } from './Settings'
import { CodeWorkspace } from './workspaces/code/CodeWorkspace'
import { useLiveTasks, useIslandState } from './useLiveTasks'
import { ToolApprovalModal } from './ToolApprovalModal'
import { ToastContainer, useToasts, pushToast } from './Toast'
import { CommandPalette } from './CommandPalette'
import { AboutCodexa } from './AboutCodexa'
import { ErrorBoundary } from './ErrorBoundary'
import { viewSwitch } from './motion'

type View = 'dashboard' | 'settings' | 'code'

export function App() {
  const [view, setView] = useState<View>('dashboard')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [approvalReq, setApprovalReq] = useState<ToolApprovalRequest | null>(null)
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>()
  const sidebarProjects: ProjectGroup[] = [] // TODO: derive from ChatService.listState()

  // Model / location state — TODO: replace with real ProviderService.list() / config
  const [activeModelId, setActiveModelId] = useState('gemini-3.5-flash-high')
  const [activeLocationId, setActiveLocationId] = useState('local')
  const [voiceActive, setVoiceActive] = useState(false)
  const MODELS: ModelOption[] = [
    { id: 'gemini-3.5-flash-high', label: 'Gemini 3.5 Flash (High)', description: 'Fastest, balanced quality' },
    { id: 'gemini-3.5-pro', label: 'Gemini 3.5 Pro', description: 'Slower, highest quality' },
    { id: 'claude-sonnet-4.5', label: 'Claude Sonnet 4.5', description: 'Strong reasoning' },
    { id: 'qwen3-coder-30b-local', label: 'Qwen3 Coder 30B (Local)', description: 'Local, no data leaves machine' },
  ]
  const LOCATIONS: LocationOption[] = [
    { id: 'local', label: 'Local' },
    { id: 'remote', label: 'Remote' },
  ]
  const islandState = useIslandState()
  const { tasks, cancel, send } = useLiveTasks('assistant')
  const { toasts, remove: removeToast } = useToasts()

  // ── Tool approval subscriptions ──────────────────────────────────────────
  useEffect(() => {
    return window.codexa.onToolApprovalRequest((req) => {
      setApprovalReq(req)
    })
  }, [])

  // ── Track active session ID ─────────────────────────────────────────────
  useEffect(() => {
    return window.codexa.onSessionCreated?.((sessionId) => {
      setActiveSessionId(sessionId)
    })
  }, [])

  useEffect(() => {
    return window.codexa.onSessionHistory?.((sessionId) => {
      setActiveSessionId(sessionId)
    })
  }, [])

  // ── Dependency check results ─────────────────────────────────────────────
  useEffect(() => {
    return window.codexa.onDepCheckResult((result) => {
      if (result.missing.length > 0) {
        pushToast({
          type: 'warning',
          message: `Optional tools missing: ${result.missing.slice(0, 3).join(', ')}${result.missing.length > 3 ? ` +${result.missing.length - 3} more` : ''}. Some features limited.`,
          duration: 8000
        })
      }
    })
  }, [])

  // ── Island status → body class ───────────────────────────────────────────
  useEffect(() => {
    if (islandState?.status === 'thinking' || islandState?.status === 'acting') {
      document.body.classList.add('agent-active')
    } else {
      document.body.classList.remove('agent-active')
    }
  }, [islandState?.status])

  // ── Global keyboard shortcuts ─────────────────────────────────────────────
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Ctrl+K or Cmd+K = Command Palette
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault()
        setPaletteOpen((o) => !o)
      }
      // Ctrl+1..2 = view shortcuts
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        const views: View[] = ['dashboard', 'code']
        const idx = parseInt(e.key) - 1
        if (idx >= 0 && idx < views.length) {
          e.preventDefault()
          const v = views[idx]
          if (v) setView(v)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // ── Workspace switch from backend ─────────────────────────────────────────
  useEffect(() => {
    return window.codexa.onWorkspaceActiveChanged((ws) => {
      const mapping: Record<string, View> = { assistant: 'dashboard', code: 'code', settings: 'settings' }
      const v = mapping[ws]
      if (v) setView((prev) => (prev !== v ? v : prev))
    })
  }, [])

  const handleSend = useCallback((text: string) => {
    send(text)
  }, [send])

  const handleApproval = useCallback((approved: boolean) => {
    if (!approvalReq) return
    window.codexa.respondToolApproval(approvalReq.taskId, approvalReq.toolId, approved)
    setApprovalReq(null)
  }, [approvalReq])

  const viewContent = useMemo(() => {
    switch (view) {
      case 'dashboard': return <Dashboard
            liveTasks={tasks}
            onSend={handleSend}
            onCancel={cancel}
            models={MODELS}
            activeModelId={activeModelId}
            onSelectModel={setActiveModelId}
            locations={LOCATIONS}
            activeLocationId={activeLocationId}
            onSelectLocation={setActiveLocationId}
            agentName="Codexa"
            onToggleVoice={() => setVoiceActive(v => !v)}
            voiceActive={voiceActive}
          />
      case 'settings': return <Settings />
      case 'code': return <CodeWorkspace />
    }
  }, [view, tasks, cancel, handleSend]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="window">
      <header className="titlebar">
        <div className="lights">
          <button className="light red" title="Close" onClick={() => window.codexa.windowControl('close')} aria-label="Close window" />
          <button className="light yellow" title="Minimize to island" onClick={() => window.codexa.windowControl('to-island')} aria-label="Minimize to island" />
          <button className="light green" title="Maximize" onClick={() => window.codexa.windowControl('maximize')} aria-label="Maximize window" />
        </div>
        <div className="titlebar-brand" aria-hidden="true">
          <span className="titlebar-brand-mark">✦</span>
          <span className="titlebar-brand-name">Codexa</span>
          <span className="titlebar-brand-sep">·</span>
          <span className="titlebar-brand-view">{view}</span>
        </div>
        <div className="spacer" />
        <button
          className="palette-trigger"
          title="Command palette (Ctrl+K)"
          onClick={() => setPaletteOpen(true)}
          aria-label="Open command palette"
        >
          <span className="palette-trigger-text" aria-hidden="true">⌘K</span>
        </button>
        <button className="avatar" onClick={() => setView((v) => (v === 'settings' ? 'dashboard' : 'settings'))} aria-label={view === 'settings' ? 'Go to dashboard' : 'Go to settings'}>
          <span className="face" aria-hidden="true" />
          <Chevron width={14} height={14} />
        </button>
      </header>

      <div className="body">
        <Sidebar
          projects={sidebarProjects}
          activeConversationId={activeSessionId}
          onNewConversation={() => setActiveSessionId(undefined)}
          onOpenConversation={setActiveSessionId}
          onOpenHistory={() => setView('settings')}
          onOpenScheduledTasks={() => setView('settings')}
          onOpenProject={() => {/* TODO: wire to FileWorkspaceService.openProject() */}}
          onOpenSettings={() => setView('settings')}
        />
        <main className={`main-pane${view !== 'dashboard' ? ' main-pane-compact' : ''}`}>
          <AnimatePresence mode="wait">
            <motion.div
              key={view}
              className="view-container"
              variants={viewSwitch}
              initial="hidden"
              animate="show"
              exit="exit"
            >
              <ErrorBoundary key={view} featureName={view}>
                {viewContent}
              </ErrorBoundary>
            </motion.div>
          </AnimatePresence>
        </main>
      </div>

      {/* Global overlays */}
      {approvalReq && (
        <ToolApprovalModal
          toolName={approvalReq.toolName}
          toolId={approvalReq.toolId}
          workspace={approvalReq.workspace}
          destructive={approvalReq.destructive}
          reason={approvalReq.reason}
          inputPreview={JSON.stringify(approvalReq.toolInput ?? {}, null, 2)}
          onRespond={(approved, _remember) => handleApproval(approved)}
        />
      )}
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onSend={handleSend} />
      <AboutCodexa open={aboutOpen} onClose={() => setAboutOpen(false)} />
      <ToastContainer toasts={toasts} onRemove={removeToast} />
    </div>
  )
}
