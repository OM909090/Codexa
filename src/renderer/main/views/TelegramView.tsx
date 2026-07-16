import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Send, Power, MessageSquare, Bot, Activity, Wifi, WifiOff, Loader2, Users, ShieldAlert } from 'lucide-react'
import type { SessionEntry } from '@shared/ipc'
import type { ChannelHealth } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'
import { useSettings } from '../hooks/useSettings'
import { useAgentStream } from '../hooks/useAgentStream'
import { useAgentControl } from '../hooks/useAgentControl'
import { useChannelHealth } from '../hooks/useChannelHealth'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { Toggle } from '../components/Toggle'
import { Composer } from '../components/Composer'
import { MessageList } from '../components/MessageList'
import { AgentBrowserPane } from './AgentBrowserPane'
import { pushToast } from '../components/Toast'
import { formatRelativeTime } from '../lib/format'
import { fadeUp } from '../lib/motion'
import './TelegramView.css'

export function TelegramView() {
  const { settings, save } = useSettings()
  const { tasks, statuses } = useAgentStream('telegram')
  const channelHealth = useChannelHealth()
  // Agent-driven browser, scoped to this workspace. When active it right-docks
  // the shared AgentBrowserPane in-place instead of yanking the user to the
  // standalone Browser view (see App's agent-control effect + VIEW_EMBEDS_BROWSER).
  const browserCtrl = useAgentControl('telegram', 'browser')
  const [sessions, setSessions] = useState<SessionEntry[]>([])

  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    void codexa.listSessions(50).then((s) => alive && setSessions(s))
    return () => {
      alive = false
    }
  }, [])

  const tgSessions = useMemo(
    () => sessions.filter((s) => s.workspace === 'telegram' || s.platform === 'telegram'),
    [sessions]
  )
  const tgTasks = tasks.filter((t) => t.workspace === 'telegram')
  const streamRef = useStickToBottom(tgTasks)
  const status = statuses['telegram']?.status ?? 'idle'
  const enabled = settings?.telegram.enabled ?? false
  const hasToken = Boolean(settings?.telegram.botToken)
  // Live bridge connection health (connected / reconnecting / disconnected),
  // distinct from the agent-run status. Owner allowlist gates who may drive the
  // agent's tools over Telegram — the most security-relevant fact for this bot.
  const health = channelHealth.telegram
  const allowedIds = settings?.telegram.allowedChatIds ?? []
  const allowAll = settings?.telegram.allowAll ?? false
  // "Inactive" = the bridge can't be running (disabled, or enabled without a
  // token) — surfaced explicitly so the page never looks mysteriously silent.
  const inactive = !enabled || !hasToken

  const send = (text: string, attachments?: import('@shared/ipc').ChatAttachment[]) => {
    if (!hasBridge) return
    void codexa.sendTaskToWorkspace('telegram', text, attachments).catch(() => pushToast('Failed to send', 'error'))
  }

  return (
    <div className={`cdx-tg ${browserCtrl.active ? 'cdx-tg--browser' : ''}`}>
      <section className="cdx-tg__main">
        <motion.header className="cdx-tg__header" variants={fadeUp} initial="hidden" animate="visible">
          <div className="cdx-tg__header-icon">
            <Send size={20} />
          </div>
          <div className="cdx-tg__header-text">
            <h1 className="cdx-tg__title">Telegram</h1>
            <p className="cdx-tg__subtitle">Control the Telegram bot bridge and monitor conversations.</p>
          </div>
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
            <MessageList tasks={tgTasks} />
          )}
        </div>

        <div className="cdx-tg__composer">
          <Composer workspace="telegram" onSend={(t, _ctx, atts) => send(t, atts)} onBrowser={browserCtrl.open} placeholder="Send a message through the Telegram workspace…" />
        </div>
      </section>

      <aside className="cdx-tg__side">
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
                  <button key={s.id} className="cdx-tg__session" onClick={() => void codexa.restoreSession(s.id).catch(() => pushToast('Failed to open session', 'error'))}>
                    <span className="cdx-tg__session-title">{s.title}</span>
                    <span className="cdx-tg__session-time">{formatRelativeTime(s.createdAt)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      </aside>

      {browserCtrl.active && (
        <AgentBrowserPane
          workspace="telegram"
          prompt={browserCtrl.prompt}
          onClose={browserCtrl.close}
        />
      )}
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
