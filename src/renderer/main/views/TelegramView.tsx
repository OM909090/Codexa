import { useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Send, Power, MessageSquare, Bot, Activity, Gauge } from 'lucide-react'
import type { SessionEntry } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { useSettings } from '../hooks/useSettings'
import { useAgentStream } from '../hooks/useAgentStream'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { Toggle } from '../components/Toggle'
import { Composer } from '../components/Composer'
import { MessageList } from '../components/MessageList'
import { WorkspaceUsage } from '../components/WorkspaceUsage'
import { pushToast } from '../components/Toast'
import { formatRelativeTime } from '../lib/format'
import { fadeUp } from '../lib/motion'
import './TelegramView.css'

export function TelegramView() {
  const { settings, save } = useSettings()
  const { tasks, statuses } = useAgentStream('telegram')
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

  const send = (text: string, attachments?: import('@shared/ipc').ChatAttachment[]) => {
    if (!hasBridge) return
    void codexa.sendTaskToWorkspace('telegram', text, attachments).catch(() => pushToast('Failed to send', 'error'))
  }

  return (
    <div className="cdx-tg">
      <section className="cdx-tg__main">
        <motion.header className="cdx-tg__header" variants={fadeUp} initial="hidden" animate="visible">
          <div className="cdx-tg__header-icon">
            <Send size={20} />
          </div>
          <div className="cdx-tg__header-text">
            <h1 className="cdx-tg__title">Telegram</h1>
            <p className="cdx-tg__subtitle">Control the Telegram bot bridge and monitor conversations.</p>
          </div>
          <span className={`cdx-tg__status cdx-tg__status--${status}`}>
            <Activity size={12} /> {status}
          </span>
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
          <Composer workspace="telegram" onSend={(t, _ctx, atts) => send(t, atts)} placeholder="Send a message through the Telegram workspace…" />
        </div>
      </section>

      <aside className="cdx-tg__side">
        <section className="cdx-panel">
          <header className="cdx-panel__head">
            <span className="cdx-panel__icon">
              <Gauge size={14} />
            </span>
            <h3 className="cdx-panel__title">Context &amp; usage</h3>
          </header>
          <div className="cdx-panel__body">
            <WorkspaceUsage workspace="telegram" />
          </div>
        </section>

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
            <p className="cdx-tg__hint">Configure the bot token in Settings → Telegram.</p>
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
    </div>
  )
}
