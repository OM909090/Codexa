import { useCallback, useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Send, Power, MessageSquare, Bot, Activity, Wifi, WifiOff, Loader2, Users, ShieldAlert, FolderOpen, PanelRight } from 'lucide-react'
import type { SessionEntry } from '@shared/ipc'
import type { ChannelHealth } from '@shared/types'
import { isSecretSet } from '@shared/settings'
import { codexa, hasBridge } from '../lib/api'
import { useSettings } from '../hooks/useSettings'
import { useAgentStream } from '../hooks/useAgentStream'
import { deriveAgentActivity } from '../lib/agentActivity'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileTabs } from '../hooks/useFileTabs'
import { useRenderArtifacts } from '../hooks/useRenderArtifacts'
import { useChannelHealth } from '../hooks/useChannelHealth'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { useWorkspaceFiles } from '../hooks/useWorkspaceFiles'
import { useProviderControls } from '../hooks/useProviderControls'
import { Toggle } from '../components/Toggle'
import { Composer } from '../components/Composer'
import { MessageList } from '../components/MessageList'
import { RenderDock } from './RenderDock'
import { BackgroundCommandsStrip } from '../components/BackgroundCommands'
import { WorkspaceFilesPane } from './WorkspaceFilesPane'
import { SubagentFocusSwitch } from './team/SubagentDrillIn'
import { TERRITORY_TAB, useTerritoryDock } from './team/territoryDock'
import { pushToast } from '../components/Toast'
import { formatRelativeTime } from '../lib/format'
import { fadeUp } from '../lib/motion'
import { swallow } from '@shared/swallow'
import './TelegramView.css'

export function TelegramView() {
  const { settings, save } = useSettings()
  const { tasks, statuses, shownSessionId } = useAgentStream('telegram')
  const channelHealth = useChannelHealth()
  // Agent-driven browser, scoped to this workspace. When active it right-docks
  // the shared AgentBrowserPane in-place instead of yanking the user to the
  // standalone Browser view (see App's agent-control effect + VIEW_EMBEDS_BROWSER).
  const browserCtrl = useAgentControl('telegram', 'browser')
  const fileTabs = useFileTabs('telegram')
  const artifacts = useRenderArtifacts('telegram')
  // The workspace's central file store — a compact rail panel (not a dock tab),
  // so browsing the list never forces the render area open; clicking a file does.
  const wsFiles = useWorkspaceFiles('telegram')
  // Agent whiteboard (tldraw), right-docked in-place like the browser/file panes.
  const whiteboardCtrl = useAgentControl('telegram', 'whiteboard')
  // Agent Territory: the subagent teams of this workspace. The dock shows its tab only
  // while the page is open, and an open page switches the layout to the dock's columns.
  const [territoryOpen, setTerritoryOpen] = useState(false)
  // Side-rail drawer state (narrow widths only — see TelegramView.css).
  const [sideOpen, setSideOpen] = useState(false)
  const territory = useTerritoryDock('telegram', () => setTerritoryOpen(true))
  const provider = useProviderControls()
  const [sessions, setSessions] = useState<SessionEntry[]>([])

  // Load the Conversations list, and refresh it when a session is created (a
  // `/new` roll, or the first device message spinning up the telegram session)
  // so the panel never goes stale after mounting once.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const load = () =>
      void codexa
        .listSessions(50)
        .then((s) => alive && setSessions(s))
        .catch((err) => swallow(err, 'ui.sessions_list_failed', { workspace: 'telegram' }, 'warn'))
    load()
    const offCreated = codexa.onSessionCreated(() => load())
    // A deleted conversation must leave the list too, not linger until remount.
    const offDeleted = codexa.onSessionDeleted(() => load())
    return () => {
      alive = false
      offCreated()
      offDeleted()
    }
  }, [])

  // Escape closes the side-rail drawer when it is open.
  useEffect(() => {
    if (!sideOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSideOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sideOpen])

  const tgSessions = useMemo(
    () => sessions.filter((s) => s.workspace === 'telegram' || s.platform === 'telegram'),
    [sessions]
  )

  // Authoritatively re-surface the ONE continuing Telegram conversation on
  // mount. TelegramView remounts on every nav to it, so this covers switching
  // away and back — including the settings→telegram roundtrip that
  // WorkspaceService.switch short-circuits (workspace === current). It restores
  // the session the BACKEND owns for this workspace (active → latestForWorkspace,
  // the same activity-ordered lookup the bridge resumes with) rather than the
  // created_at-newest `listRecent` pick, which diverges when more than one
  // telegram session row exists — the root of the "fresh session on every
  // switch / device turns never show up" bug. The resulting `session:history`
  // rebuilds the transcript via useAgentStream.
  useEffect(() => {
    if (!hasBridge) return
    void codexa
      .restoreWorkspaceSession('telegram')
      .catch((err) => swallow(err, 'ui.restore_session_failed', { workspace: 'telegram' }, 'warn'))
  }, [])

  const tgTasks = useMemo(() => tasks.filter((t) => t.workspace === 'telegram'), [tasks])
  const streamRef = useStickToBottom(tgTasks, shownSessionId)
  const runningTask = tgTasks.find((t) => t.status === 'running')
  const activity = deriveAgentActivity(runningTask)
  // Stop only what this view shows as running — the same per-task cancel the
  // other workspaces use, so the composer has a working Stop button here too.
  const stopRunning = () => {
    const running = tgTasks.filter((t) => t.status === 'running').map((t) => t.taskId)
    if (running.length === 0) return
    void Promise.all(running.map((id) => codexa.cancelTask(id))).catch(() => pushToast('Failed to stop the task', 'error'))
  }
  const status = statuses['telegram']?.status ?? 'idle'
  const enabled = settings?.telegram.enabled ?? false
  // The renderer only ever receives a REDACTED copy of settings, so this is a
  // PRESENCE test, not a value test. It used to be `Boolean(botToken)`, which was
  // permanently false because the token was blanked to '' — making `inactive`
  // permanently true (the page claimed the bridge was not running even while it
  // was connected) and the health chip below unreachable dead code.
  const hasToken = isSecretSet(settings?.telegram.botToken)
  // Live bridge connection health (connected / reconnecting / disconnected),
  // distinct from the agent-run status. Owner allowlist gates who may drive the
  // agent's tools over Telegram — the most security-relevant fact for this bot.
  const health = channelHealth.telegram
  const allowedIds = settings?.telegram.allowedChatIds ?? []
  const allowAll = settings?.telegram.allowAll ?? false
  // "Inactive" = the bridge can't be running (disabled, or enabled without a
  // token) — surfaced explicitly so the page never looks mysteriously silent.
  const inactive = !enabled || !hasToken

  // A file a subagent or Telegram agent reply names opens in this workspace's render dock.
  const openFileInDock = useCallback((path: string): void => {
    if (!hasBridge) return
    void codexa.openWorkspaceFile('telegram', path).catch(() => pushToast('Could not open that file', 'error'))
  }, [])

  const send = (text: string, attachments?: import('@shared/ipc').ChatAttachment[]) => {
    if (!hasBridge) return
    void codexa.sendTaskToWorkspace('telegram', text, attachments).catch(() => pushToast('Failed to send', 'error'))
  }

  return (
    <div className={`cdx-tg ${browserCtrl.active || fileTabs.files.length > 0 || artifacts.artifacts.length > 0 || whiteboardCtrl.active || territoryOpen ? 'cdx-tg--browser' : ''}${sideOpen ? ' cdx-tg--side-open' : ''}`}>
      <section className="cdx-tg__main">
        <SubagentFocusSwitch workspace="telegram" onOpenFile={openFileInDock}>
        <motion.header className="cdx-tg__header" variants={fadeUp} initial="hidden" animate="visible">
          <div className="cdx-tg__header-icon">
            <Send size={20} />
          </div>
          <div className="cdx-tg__header-text">
            <h1 className="cdx-tg__title">Telegram</h1>
            <p className="cdx-tg__subtitle">Control the Telegram bot bridge and monitor conversations.</p>
          </div>
          <button
            type="button"
            className="cdx-tg__side-toggle"
            aria-expanded={sideOpen}
            aria-controls="cdx-tg-side"
            aria-label={sideOpen ? 'Hide bot panel' : 'Show bot panel'}
            title={sideOpen ? 'Hide bot panel' : 'Show bot panel'}
            onClick={() => setSideOpen((v) => !v)}
          >
            <PanelRight size={16} />
          </button>
          <div className="cdx-tg__health-group">
            <ConnectionChip health={health} inactive={inactive} enabled={enabled} hasToken={hasToken} />
            {(status === 'running' || status === 'error') && (
              <span className={`cdx-tg__status cdx-tg__status--${status}`}>
                <Activity size={12} /> {status === 'running' ? 'working' : 'error'}
              </span>
            )}
          </div>
        </motion.header>

        <div className="cdx-tg__stream" role="log" aria-live="polite" ref={streamRef}>
          {tgTasks.length === 0 ? (
            <div className="cdx-tg__empty">
              <Bot size={26} />
              <p>No Telegram activity yet.</p>
            </div>
          ) : (
            <MessageList
              tasks={tgTasks}
              onOpenFile={openFileInDock}
            />
          )}
        </div>

        <div className="cdx-tg__composer">
            <BackgroundCommandsStrip taskId={tgTasks[tgTasks.length - 1]?.taskId} />
            <Composer
              workspace="telegram"
              onSend={(t, _ctx, atts) => send(t, atts)}
              placeholder="Send a message through the Telegram workspace…"
              activity={activity}
              busy={runningTask !== undefined}
              onCancel={stopRunning}
              models={provider.models}
              activeModel={provider.activeModel}
              onModelChange={provider.setModel}
              effort={provider.effort}
              onEffortChange={provider.setEffort}
              supportsReasoning={provider.supportsReasoning}
              efforts={provider.efforts}
            />
        </div>
        </SubagentFocusSwitch>
      </section>

      <aside className="cdx-tg__side" id="cdx-tg-side">
        <section className="cdx-panel">
          <header className="cdx-panel__head">
            <span className="cdx-panel__icon">
              <Power size={14} />
            </span>
            <h3 className="cdx-panel__title">Bot</h3>
          </header>
          <div className="cdx-panel__body">
            <div className="cdx-tg__row">
              <span>Enable bot</span>
              <Toggle
                checked={enabled}
                disabled={!settings}
                onChange={(v) => save({ telegram: { enabled: v } }).catch(() => pushToast('Save failed', 'error'))}
                label="Enable Telegram bot"
              />
            </div>
            <div className="cdx-tg__token">
              <span className="cdx-tg__token-label">Bot token</span>
              <span className={`cdx-tg__token-state ${hasToken ? 'set' : ''}`}>
                {hasToken ? 'Configured' : 'Not set'}
              </span>
            </div>
            {enabled && !hasToken && (
              <p className="cdx-tg__warn">
                <ShieldAlert size={12} /> Enabled but no token — the bot won't connect until you add one.
              </p>
            )}
            <div className="cdx-tg__row">
              <span className="cdx-tg__row-label"><Users size={13} /> Allowed chats</span>
              <span className="cdx-tg__allow">
                {allowAll ? 'Everyone' : allowedIds.length === 0 ? 'Pairs with first sender' : `${allowedIds.length} allowed`}
              </span>
            </div>
            {!allowAll && allowedIds.length > 0 && (
              <div className="cdx-tg__ids">
                {allowedIds.map((id) => (
                  <span key={id} className="cdx-tg__id">{id}</span>
                ))}
              </div>
            )}
            {allowAll && (
              <p className="cdx-tg__warn">
                <ShieldAlert size={12} /> The bot answers every Telegram user — anyone who finds it can drive the agent's tools.
              </p>
            )}
            <p className="cdx-tg__hint">Configure the bot token and allowlist in Settings → Telegram.</p>
          </div>
        </section>

        <section className="cdx-panel">
          <header className="cdx-panel__head">
            <span className="cdx-panel__icon">
              <MessageSquare size={14} />
            </span>
            <h3 className="cdx-panel__title">Conversations</h3>
          </header>
          <div className="cdx-panel__body">
            {tgSessions.length === 0 ? (
              <p className="cdx-tg__hint">No Telegram conversations.</p>
            ) : (
              <div className="cdx-tg__sessions">
                {tgSessions.map((s) => (
                  <button key={s.id} className="cdx-tg__session" onClick={() => { void codexa.restoreSession(s.id).catch(() => pushToast('Failed to open session', 'error')); setSideOpen(false) }}>
                    <span className="cdx-tg__session-title">{s.title}</span>
                    <span className="cdx-tg__session-time">{formatRelativeTime(s.createdAt)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>

        <section className="cdx-panel">
          <header className="cdx-panel__head">
            <span className="cdx-panel__icon">
              <FolderOpen size={14} />
            </span>
            <h3 className="cdx-panel__title">Files</h3>
          </header>
          <div className="cdx-panel__body">
            <WorkspaceFilesPane workspace="telegram" tree={wsFiles.tree} />
          </div>
        </section>
      </aside>

      {sideOpen && (
        <button type="button" className="cdx-tg__side-backdrop" aria-label="Close bot panel" onClick={() => setSideOpen(false)} />
      )}

      <RenderDock
        workspace="telegram"
        browser={browserCtrl}
        whiteboard={whiteboardCtrl}
        files={fileTabs.files}
        onCloseFile={fileTabs.close}
        artifacts={artifacts.artifacts}
        onCloseArtifact={artifacts.close}
        leadingTabs={territoryOpen ? territory.leadingTabs : []}
        focusLeading={territory.focusLeading}
        onCloseLeading={(id) => {
          if (id === TERRITORY_TAB) setTerritoryOpen(false)
        }}
      />
    </div>
  )
}

/** Channel-health status → chip label + icon. */
const HEALTH_META: Record<ChannelHealth['status'], { label: string; icon: typeof Wifi }> = {
  connected: { label: 'Connected', icon: Wifi },
  degraded: { label: 'Degraded', icon: Wifi },
  disconnected: { label: 'Disconnected', icon: WifiOff },
  retrying: { label: 'Reconnecting', icon: Loader2 }
}

/**
 * Live Telegram bridge connection status. When the bot can't be running yet
 * (disabled, or enabled without a token) it says WHY instead of showing a
 * misleading "disconnected"; otherwise it reflects the live `channel:health`
 * signal, spinning while reconnecting and surfacing the detail (e.g. "polling
 * conflict").
 */
function ConnectionChip({
  health,
  inactive,
  enabled,
  hasToken
}: {
  health?: ChannelHealth
  inactive: boolean
  enabled: boolean
  hasToken: boolean
}) {
  if (inactive) {
    const reason = !enabled ? 'Disabled' : !hasToken ? 'No token' : 'Inactive'
    return (
      <span className="cdx-tg__conn cdx-tg__conn--inactive" title="Bot is not running">
        <WifiOff size={12} /> {reason}
      </span>
    )
  }
  const status = health?.status ?? 'retrying'
  const meta = HEALTH_META[status]
  const Icon = meta.icon
  return (
    <span
      className={`cdx-tg__conn cdx-tg__conn--${status}`}
      title={health?.detail ? `${meta.label}: ${health.detail}` : meta.label}
    >
      <Icon size={12} className={status === 'retrying' ? 'cdx-spin' : undefined} /> {meta.label}
      {health?.detail ? ` · ${health.detail}` : ''}
    </span>
  )
}
