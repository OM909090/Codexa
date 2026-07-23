import { useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import {
  MessageCircle,
  QrCode,
  RefreshCw,
  LogOut,
  Loader2,
  CheckCircle2,
  Search,
  Pause,
  Play,
  ShieldAlert,
  ShieldOff,
  WifiOff,
  AlertTriangle,
  Users,
  X
} from 'lucide-react'
import type { WhatsAppContact, WhatsAppStatus } from '@shared/types'
import { useWhatsApp } from '../hooks/useWhatsApp'
import { useChannelHealth } from '../hooks/useChannelHealth'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileTabs } from '../hooks/useFileTabs'
import { useRenderArtifacts } from '../hooks/useRenderArtifacts'
import { useAgentStream, type TimelineTask } from '../hooks/useAgentStream'
import { deriveAgentActivity } from '../lib/agentActivity'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { useSettings } from '../hooks/useSettings'
import { Button } from '../components/Button'
import { Toggle } from '../components/Toggle'
import { AgentActivity } from '../components/AgentActivity'
import { STOP_LABEL } from '../components/MessageList'
import { RenderDock } from './RenderDock'
import { pushToast } from '../components/Toast'
import { fadeUp } from '../lib/motion'
import './WhatsAppView.css'

/** The most recent notable agent signal for the WhatsApp workspace, so errors,
 *  abnormal stops, and live work are persistently visible on the tab (parity
 *  with Telegram/assistant/code) — not just a transient toast. */
type WaAgentSignal = { tone: 'error' | 'stopped' | 'working'; text: string; taskId: string }

function deriveWaAgentSignal(tasks: TimelineTask[], status: string): WaAgentSignal | null {
  const t = tasks[tasks.length - 1]
  if (t) {
    if (t.status === 'error') {
      const err = [...t.items].reverse().find((it) => it.kind === 'text' && it.text.startsWith('⚠'))
      const text = err && err.kind === 'text' ? err.text.replace(/^⚠\s*/, '') : 'The agent hit an error.'
      return { tone: 'error', text, taskId: t.taskId }
    }
    if (t.doneReason && t.doneReason !== 'end_turn' && t.doneReason !== 'cancelled') {
      return { tone: 'stopped', text: STOP_LABEL[t.doneReason] ?? 'Stopped', taskId: t.taskId }
    }
  }
  if (status === 'running') {
    // Prefer a transient notice (retry countdown); otherwise show the live
    // phase (Thinking / Searching the web / …) rather than a static label.
    const notice = t ? [...t.items].reverse().find((it) => it.kind === 'notice') : undefined
    const phase = deriveAgentActivity(t)
    const text = notice && notice.kind === 'notice' ? notice.text : phase.active ? phase.label : 'Working'
    return { tone: 'working', text, taskId: t?.taskId ?? 'running' }
  }
  return null
}

const STATUS_META: Record<WhatsAppStatus, { label: string; color: string }> = {
  disconnected: { label: 'Disconnected', color: 'var(--cdx-text-muted)' },
  connecting: { label: 'Connecting…', color: 'var(--cdx-state-warning, #f59e0b)' },
  qr: { label: 'Scan to link', color: 'var(--cdx-ws-whatsapp)' },
  connected: { label: 'Connected', color: 'var(--cdx-ws-whatsapp)' },
  logged_out: { label: 'Logged out', color: 'var(--cdx-state-error, #ef4444)' }
}

const BUCKET_LABEL: Record<WhatsAppContact['status'], string> = {
  engaged: 'Chatted',
  known_unchatted: 'Saved',
  external_only: 'External'
}

export function WhatsAppView() {
  const { state, contacts, messages, connect, disconnect, setPaused, setAutoReply, refresh, loadHistory } = useWhatsApp()
  const { settings, save } = useSettings()
  const channelHealth = useChannelHealth()
  // Agent activity for this workspace — surfaced as a persistent in-view strip
  // (errors / abnormal stops / live work), so a failure isn't only an 8s toast.
  const { tasks, statuses } = useAgentStream('whatsapp')
  const [dismissedTask, setDismissedTask] = useState<string | null>(null)
  // Agent-driven browser, scoped to this workspace. When active it right-docks
  // the shared AgentBrowserPane in-place instead of yanking the user to the
  // standalone Browser view (see App's agent-control effect + VIEW_EMBEDS_BROWSER).
  const browserCtrl = useAgentControl('whatsapp', 'browser')
  const fileTabs = useFileTabs('whatsapp')
  const artifacts = useRenderArtifacts('whatsapp')
  // Agent whiteboard (tldraw), right-docked in-place like the browser/file panes.
  const whiteboardCtrl = useAgentControl('whatsapp', 'whiteboard')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)

  const connected = state.status === 'connected'
  const meta = STATUS_META[state.status]
  // Live transport health from the bus — surfaces reconnection/degradation that
  // the coarse Baileys pairing status (connected/qr/logged_out) doesn't convey.
  const waHealth = channelHealth.whatsapp
  const showHealth = waHealth && waHealth.status !== 'connected' && (connected || waHealth.status === 'retrying')
  // Persistent in-view agent activity/error strip (parity with the other
  // workspaces). Errors/abnormal-stops are dismissible; a live "working" state
  // is not (it clears itself when the turn ends).
  const waTasks = tasks.filter((t) => t.workspace === 'whatsapp')
  const agentStatus = statuses['whatsapp']?.status ?? 'idle'
  const agentSignal = deriveWaAgentSignal(waTasks, agentStatus)
  const agentDismissible = agentSignal?.tone === 'error' || agentSignal?.tone === 'stopped'
  const showAgentStrip = agentSignal && !(agentDismissible && agentSignal.taskId === dismissedTask)

  const selectContact = (jid: string) => {
    setSelected(jid)
    loadHistory(jid)
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const base = q
      ? contacts.filter((c) => c.name.toLowerCase().includes(q) || c.jid.includes(q))
      : contacts
    // Surface 1:1 chats ABOVE groups so a large group list (often dozens) can't
    // bury the DM contacts — the "I can only see groups, not contacts" report.
    // Order within each section preserves the backend's recency sort.
    const dms = base.filter((c) => c.kind !== 'group')
    const groups = base.filter((c) => c.kind === 'group')
    return [...dms, ...groups]
  }, [contacts, query])

  const selectedMsgs = selected ? messages[selected] ?? [] : []
  const selectedContact = selected ? contacts.find((c) => c.jid === selected) : undefined
  const msgsRef = useStickToBottom(selectedMsgs)

  const handleConnect = () => {
    connect()
    // Persist so the workspace auto-resumes on next launch.
    void save({ whatsapp: { enabled: true } }).catch(() => undefined)
  }

  const handleUnlink = () => {
    disconnect()
    void save({ whatsapp: { enabled: false } }).catch(() => undefined)
    setSelected(null)
    pushToast('WhatsApp unlinked', 'info')
  }

  return (
    <div className={`cdx-wa ${browserCtrl.active || fileTabs.files.length > 0 || artifacts.artifacts.length > 0 || whiteboardCtrl.active ? 'cdx-wa--browser' : ''}`}>
      <motion.header className="cdx-wa__head" variants={fadeUp} initial="hidden" animate="visible">
        <div className="cdx-wa__title">
          <span className="cdx-wa__logo"><MessageCircle size={16} /></span>
          <div>
            <h1>WhatsApp</h1>
            <span className="cdx-wa__status" style={{ color: meta.color }}>
              <span className="cdx-wa__status-dot" style={{ background: meta.color }} />
              {meta.label}
              {state.me ? ` · ${state.me.name}` : ''}
            </span>
            {showHealth && waHealth && (
              <span className={`cdx-wa__health cdx-wa__health--${waHealth.status}`} title={waHealth.detail ?? ''}>
                {waHealth.status === 'retrying' ? <Loader2 size={11} className="cdx-spin" /> : <WifiOff size={11} />}
                {waHealth.status === 'retrying' ? 'Reconnecting' : waHealth.status === 'degraded' ? 'Degraded' : 'Offline'}
                {waHealth.detail ? ` · ${waHealth.detail}` : ''}
              </span>
            )}
          </div>
        </div>
        <div className="cdx-wa__actions">
          <label className="cdx-wa__auto">
            <span>Auto-reply</span>
            <Toggle checked={state.autoReply} onChange={setAutoReply} label="Auto-reply" />
          </label>
          {connected ? (
            <Button size="sm" variant="outline" leading={<LogOut size={14} />} onClick={handleUnlink}>
              Unlink
            </Button>
          ) : (
            <Button size="sm" variant="solid" leading={<RefreshCw size={14} />} onClick={handleConnect} disabled={state.status === 'connecting'}>
              {state.status === 'connecting' ? 'Connecting…' : 'Generate QR'}
            </Button>
          )}
        </div>
      </motion.header>

      {showAgentStrip && agentSignal && (
        <div className={`cdx-wa__agent cdx-wa__agent--${agentSignal.tone}`} role="status" aria-live="polite">
          {agentSignal.tone === 'working' ? (
            <AgentActivity label={agentSignal.text} />
          ) : (
            <>
              <AlertTriangle size={13} />
              <span className="cdx-wa__agent-text">{agentSignal.text}</span>
              {agentDismissible && (
                <button
                  className="cdx-wa__agent-x"
                  onClick={() => setDismissedTask(agentSignal.taskId)}
                  aria-label="Dismiss agent message"
                  title="Dismiss"
                >
                  <X size={13} />
                </button>
              )}
            </>
          )}
        </div>
      )}

      {!connected ? (
        <Pairing status={state.status} qr={state.qr} onConnect={handleConnect} enabled={settings?.whatsapp.enabled ?? false} />
      ) : (
        <div className="cdx-wa__main">
          <aside className="cdx-wa__contacts">
            <div className="cdx-wa__search">
              <Search size={13} className="cdx-wa__search-icon" />
              <input
                className="cdx-wa__search-input"
                placeholder={`Search ${contacts.length} contacts…`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button className="cdx-wa__refresh" onClick={refresh} aria-label="Refresh contacts" title="Refresh">
                <RefreshCw size={13} />
              </button>
            </div>
            <div className="cdx-wa__contact-list">
              {filtered.length === 0 ? (
                <div className="cdx-wa__contacts-empty">
                  <p>{contacts.length === 0 ? 'No conversations synced yet.' : 'No matches'}</p>
                  {contacts.length === 0 && (
                    <span>They appear here as your chats sync or people message you.</span>
                  )}
                </div>
              ) : (
                filtered.map((c) => (
                  <button
                    key={c.jid}
                    className={`cdx-wa__contact ${selected === c.jid ? 'active' : ''}`}
                    onClick={() => selectContact(c.jid)}
                  >
                    <span className="cdx-wa__avatar">{initials(c.name)}</span>
                    <span className="cdx-wa__contact-body">
                      <span className="cdx-wa__contact-name">{c.name}</span>
                      <span className="cdx-wa__contact-sub">
                        {c.kind === 'group' ? (
                          <span className="cdx-wa__bucket cdx-wa__bucket--engaged">
                            <Users size={10} /> {c.display ?? 'Group'}
                          </span>
                        ) : (
                          <>
                            {c.flag ? <span className="cdx-wa__flag">{c.flag}</span> : null}
                            <span className={`cdx-wa__bucket cdx-wa__bucket--${c.status}`}>
                              {c.country ?? BUCKET_LABEL[c.status]}
                            </span>
                          </>
                        )}
                      </span>
                    </span>
                    {c.quarantined ? (
                      <ShieldOff size={12} className="cdx-wa__quarantine-ic" aria-label="Quarantined — auto-reply held" />
                    ) : c.paused ? (
                      <Pause size={12} className="cdx-wa__paused-ic" aria-label="Paused" />
                    ) : null}
                  </button>
                ))
              )}
            </div>
          </aside>

          <main className="cdx-wa__convo">
            {selectedContact ? (
              <>
                <div className="cdx-wa__convo-head">
                  <span className="cdx-wa__avatar">{initials(selectedContact.name)}</span>
                  <div className="cdx-wa__convo-id">
                    <span className="cdx-wa__contact-name">{selectedContact.name}</span>
                    <span className="cdx-wa__convo-jid">{selectedContact.display ?? prettyJid(selectedContact.jid)}</span>
                  </div>
                  <Button
                    size="xs"
                    variant={selectedContact.paused ? 'solid' : 'ghost'}
                    leading={selectedContact.paused ? <Play size={13} /> : <Pause size={13} />}
                    onClick={() => setPaused(selectedContact.jid, !selectedContact.paused)}
                  >
                    {selectedContact.kind === 'group'
                      ? (selectedContact.paused ? 'Activate here' : 'Hold in group')
                      : (selectedContact.paused ? 'Resume agent' : 'Pause agent')}
                  </Button>
                </div>
                {selectedContact.quarantined && (
                  <div className="cdx-wa__quarantine-banner">
                    <ShieldOff size={14} />
                    <span>
                      Auto-reply is <b>quarantined</b> for this chat after repeated turn failures poisoned its
                      context. Replies are held to protect it — take over manually below, or resume the agent to retry.
                    </span>
                  </div>
                )}
                <div className="cdx-wa__msgs" ref={msgsRef}>
                  {selectedMsgs.length === 0 ? (
                    <p className="cdx-wa__empty">No messages yet in this session.</p>
                  ) : (
                    selectedMsgs.map((m, i) => (
                      <motion.div
                        key={`${m.jid}-${m.createdAt}-${i}`}
                        className={`cdx-wa__msg ${m.direction}`}
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                      >
                        <span className="cdx-wa__msg-text">{m.text}</span>
                        <span className="cdx-wa__msg-time">{new Date(m.createdAt).toLocaleTimeString()}</span>
                      </motion.div>
                    ))
                  )}
                </div>
                <div className="cdx-wa__convo-foot">
                  <ShieldAlert size={12} />
                  The agent replies autonomously. Pause to take over this thread yourself.
                </div>
              </>
            ) : (
              <div className="cdx-wa__placeholder">
                <MessageCircle size={26} />
                <p>Select a contact to watch the live conversation.</p>
              </div>
            )}
          </main>
        </div>
      )}

      <RenderDock
        workspace="whatsapp"
        browser={browserCtrl}
        whiteboard={whiteboardCtrl}
        files={fileTabs.files}
        onCloseFile={fileTabs.close}
        artifacts={artifacts.artifacts}
        onCloseArtifact={artifacts.close}
      />
    </div>
  )
}

function Pairing({
  status,
  qr,
  onConnect,
  enabled
}: {
  status: WhatsAppStatus
  qr?: string
  onConnect: () => void
  enabled: boolean
}) {
  return (
    <div className="cdx-wa__pair">
      <div className="cdx-wa__pair-card">
        <div className="cdx-wa__qr-frame">
          {qr ? (
            <img src={qr} alt="WhatsApp pairing QR" className="cdx-wa__qr" />
          ) : status === 'connecting' ? (
            <div className="cdx-wa__qr-ph"><Loader2 size={28} className="cdx-spin" /><span>Preparing link…</span></div>
          ) : status === 'logged_out' ? (
            <div className="cdx-wa__qr-ph"><QrCode size={28} /><span>Session ended — generate a new code</span></div>
          ) : (
            <div className="cdx-wa__qr-ph"><QrCode size={28} /><span>Generate a QR to link your phone</span></div>
          )}
        </div>
        <div className="cdx-wa__steps">
          <h2>Link WhatsApp</h2>
          <ol>
            <li>Open WhatsApp on your phone</li>
            <li>Tap <b>Settings → Linked devices → Link a device</b></li>
            <li>Scan this QR code</li>
          </ol>
          {!qr && (
            <Button leading={<QrCode size={15} />} variant="solid" onClick={onConnect} disabled={status === 'connecting'}>
              {status === 'connecting' ? 'Generating…' : 'Generate QR'}
            </Button>
          )}
          {qr && (
            <p className="cdx-wa__hint"><CheckCircle2 size={13} /> Waiting for you to scan… the code refreshes automatically.</p>
          )}
          {enabled && status !== 'connecting' && (
            <p className="cdx-wa__hint cdx-wa__hint--muted">Workspace enabled — it will auto-reconnect on launch.</p>
          )}
        </div>
      </div>
    </div>
  )
}

function initials(name: string): string {
  const parts = name.replace(/^\+/, '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  if (parts.length === 1) return (parts[0] ?? '').slice(0, 2).toUpperCase()
  return ((parts[0]?.[0] ?? '') + (parts[1]?.[0] ?? '')).toUpperCase()
}

/** Human-facing thread identifier. Only a real phone number gets a leading `+`;
 *  a group id or a LID (`@lid`) is NEVER rendered as `+<opaque-id>` (that showed
 *  up as a random wrong-country number). The backend usually supplies a resolved
 *  `display`; this is the fallback. */
function prettyJid(jid: string): string {
  if (jid.endsWith('@g.us')) return 'Group chat'
  const user = (jid.split('@')[0] ?? jid).split(':')[0] ?? ''
  if (jid.endsWith('@lid') || !/^\d+$/.test(user)) return 'WhatsApp user'
  return `+${user}`
}
