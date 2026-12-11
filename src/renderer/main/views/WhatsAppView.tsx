import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { WhatsAppMaster } from './WhatsAppMaster'
import { WaOwnerComposer } from '../components/WaOwnerComposer'
import { WA_MASTER_CONVERSATION_ID } from '@shared/waMaster'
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
  BookOpen,
  Users,
  X,
  Info,
  Image as ImageIcon,
  Images,
  Film,
  Mic,
  FileText,
  Download
} from 'lucide-react'
import type { WhatsAppContact, WhatsAppMediaBlob, WhatsAppMediaKind, WhatsAppMessage, WhatsAppStatus } from '@shared/types'
import type { WhatsAppContextUsage, WhatsAppContactLearning } from '@shared/ipc'
import { useWhatsApp } from '../hooks/useWhatsApp'
import { useContextWindow } from '../hooks/useContextWindow'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'
import { useChannelHealth } from '../hooks/useChannelHealth'
import { useAgentControl } from '../hooks/useAgentControl'
import { useFileTabs } from '../hooks/useFileTabs'
import { useRenderArtifacts } from '../hooks/useRenderArtifacts'
import { useAgentStream, type TimelineTask } from '../hooks/useAgentStream'
import { deriveAgentActivity } from '../lib/agentActivity'
import { getWaMedia, putWaMedia, waMediaKey } from '../lib/waMediaCache'
import { openImage } from '../lib/imageViewer'
import { waScopeLabel } from '../lib/waChatScope'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { useSettings } from '../hooks/useSettings'
import { Button } from '../components/Button'
import { Toggle } from '../components/Toggle'
import { AgentActivity } from '../components/AgentActivity'
import { WaStepsRail } from '../components/WaStepsRail'
import { WaContextPanel } from '../components/WaContextPanel'
import { STOP_LABEL } from '../components/MessageList'
import { RenderDock } from './RenderDock'
import { pushToast } from '../components/Toast'
import { fadeUp } from '../lib/motion'
import { errorText } from '../lib/format'
import { splitTextWithFileLinks } from '../lib/fileLinkParser'
import { confirmDialog } from '../lib/confirmDialog'
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap'
import './WhatsAppView.css'

/** Render WhatsApp message text with clickable file-name links that open in Codexa's viewer. */
function LinkedWaText({ text, onOpenFile }: { text: string; onOpenFile: (path: string) => void }) {
  const segments = useMemo(() => splitTextWithFileLinks(text), [text])
  if (segments.length === 0) return <>{text}</>
  if (segments.length === 1 && segments[0]?.type === 'text') return <>{text}</>
  return (
    <>
      {segments.map((seg, idx) =>
        seg.type === 'text' ? (
          seg.value
        ) : (
          <button
            key={`wa-fl-${idx}-${seg.ref.path}`}
            type="button"
            className="cdx-md__filelink"
            title={`Open ${seg.ref.path}${seg.ref.line ? `:${seg.ref.line}` : ''}`}
            onClick={(e) => {
              e.stopPropagation()
              onOpenFile(seg.ref.path)
            }}
          >
            <FileText size={11} className="cdx-md__filelink-ic" aria-hidden="true" />
            <span>{seg.ref.label}</span>
          </button>
        )
      )}
    </>
  )
}

/** The most recent notable agent signal for the WhatsApp workspace, so errors,
 *  abnormal stops, and live work are persistently visible on the tab (parity
 *  with Telegram/assistant/code) — not just a transient toast. */
type WaAgentSignal = { tone: 'error' | 'stopped' | 'working'; text: string; taskId: string }

/** How many of the newest attachments in a conversation load without a tap.
 *  Kept small on purpose: every one of them is an IPC download, and the IPC
 *  rate limit is per window (see IpcGuard) — a bigger number is what let a
 *  media-heavy group lock the whole window out. */
const AUTO_DOWNLOAD_MEDIA = 8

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
  const { state, contacts, messages, connect, disconnect, setPaused, setAutoReply, refresh, loadHistory, getContactLearning, getKnowledgeCount, forgetContact, acceptStagedWrite, rejectStagedWrite } = useWhatsApp()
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
  // Learning drawer — owner-only read of what the proxy knows about the
  // selected contact (profile + scoped notes) with an owner-facing Forget.
  const [learningOpen, setLearningOpen] = useState(false)
  // Memory panel (Item 8) — the per-chat dossier (facts, knowledge count,
  // memory books) with its scope label. Dossier facts + books read the SAME
  // `learning` fetch as the Learning drawer above; the knowledge count comes
  // from its own `whatsapp:knowledge-count` IPC (Item 4 (a)) — see the fetch
  // effect below, which runs when either panel is open.
  const [memoryOpen, setMemoryOpen] = useState(false)
  const memoryBtnRef = useRef<HTMLButtonElement | null>(null)
  const learningDrawerRef = useRef<HTMLDivElement | null>(null)
  const memoryDrawerRef = useRef<HTMLDivElement | null>(null)
  useDialogFocusTrap(learningOpen, learningDrawerRef, () => setLearningOpen(false))
  useDialogFocusTrap(memoryOpen, memoryDrawerRef, () => setMemoryOpen(false))
  // Chats (per-contact conversations) or Master (the control surface over every worker).
  const [mode, setMode] = useState<'chats' | 'master'>('chats')
  const masterTasks = useMemo(
    () =>
      tasks.filter(
        (t) =>
          t.workspace === 'whatsapp' &&
          (t.conversationId === WA_MASTER_CONVERSATION_ID ||
            (typeof t.conversationId === 'string' && t.conversationId.startsWith(`${WA_MASTER_CONVERSATION_ID}:`)))
      ),
    [tasks]
  )
  const [learning, setLearning] = useState<WhatsAppContactLearning | null>(null)
  const [learningLoading, setLearningLoading] = useState(false)
  // Per-chat knowledge-graph node count for the Memory panel (Item 4 (a)).
  // Null = unknown yet, or the store cannot count — the panel shows '—'.
  const [knowledgeCount, setKnowledgeCount] = useState<number | null>(null)
  const [forgetting, setForgetting] = useState(false)
  // Per-conversation context-window fill (jid → last-turn input tokens). Every
  // WhatsApp user/group has its OWN durable session, so this shows how much of
  // each one's context is used vs left. The window size is shared (the active
  // model), resolved once via useContextWindow; the fill is per-JID.
  const ctxWindow = useContextWindow('whatsapp')
  const [ctxUsage, setCtxUsage] = useState<Record<string, WhatsAppContextUsage>>({})
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const pull = (): void => {
      // Defensive: this getter is a newer addition, so a renderer running against
      // an OLDER preload (a stale dev HMR reload, or a version skew) would not
      // have it. Calling an undefined method throws synchronously here and, from
      // inside an effect, takes the WHOLE WhatsApp view down via the error
      // boundary. Guard + try/catch so a missing/failing getter just hides the
      // context bar — never blanks the workspace.
      if (typeof codexa.whatsappContextUsage !== 'function') return
      try {
        void codexa
          .whatsappContextUsage()
          .then((rows) => {
            if (!alive) return
            const map: Record<string, WhatsAppContextUsage> = {}
            for (const r of rows) map[r.jid] = r
            setCtxUsage(map)
          })
          .catch((err) => swallow(err, 'ui.wa_context_usage_failed', {}, 'warn'))
      } catch (err) {
        swallow(err, 'ui.wa_context_usage_failed', {}, 'warn')
      }
    }
    pull()
    // Re-pull whenever a message lands (a turn ran → fill changed).
    const offMsg = codexa.onWhatsAppMessage(() => pull())
    return () => {
      alive = false
      offMsg()
    }
  }, [])

  const connected = state.status === 'connected'
  // Learning drawer effect — when the Learning drawer OR the Memory panel
  // (Item 8) is open for the selected contact, pull the profile + scoped
  // notes. Both panels render from this one fetch; changes on select or
  // when either panel is toggled; we do not poll on every message (it's the
  // owner peeking, not the agent — the information it shows was learned at
  // *some* point and is fine to sit while open; the owner can re-click to
  // refresh, since the drawer is a one-shot peek, not a live feed).
  useEffect(() => {
    if (!hasBridge || (!learningOpen && !memoryOpen) || !selected) return
    let alive = true
    setLearningLoading(true)
    setLearning(null)
    setKnowledgeCount(null)
    getContactLearning(selected)
      .then((res) => {
        if (!alive) return
        setLearning(res)
        setLearningLoading(false)
      })
      .catch((err) => {
        if (!alive) return
        swallow(err, 'ui.wa_learning_pull_failed', {}, 'warn')
        setLearningLoading(false)
      })
    // Per-chat knowledge count (Item 4 (a)): the Memory panel's count, from
    // the `whatsapp:knowledge-count` IPC — live nodes in this chat's exact KG
    // scope. Fetched only when the Memory panel is open; a null count (the
    // store cannot count) keeps the panel's '—'.
    if (memoryOpen) {
      getKnowledgeCount(selected)
        .then((res) => {
          if (!alive || !res || res.jid !== selected) return
          setKnowledgeCount(res.count)
        })
        .catch((err) => {
          if (!alive) return
          swallow(err, 'ui.wa_knowledge_count_failed', {}, 'warn')
        })
    }
    return () => {
      alive = false
    }
  }, [learningOpen, memoryOpen, selected, getContactLearning, getKnowledgeCount])
  // Esc / outside-dismiss for the learning drawer.
  useEffect(() => {
    if (!learningOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLearningOpen(false)
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('.cdx-wa__learning-drawer, .cdx-wa__learning-chip')) return
      setLearningOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [learningOpen])
  // Esc / outside-dismiss for the Memory panel (Item 8). Unlike the Learning
  // drawer above (which predates focus return), closing here returns focus
  // to the Memory button — the NotificationBell pattern.
  useEffect(() => {
    if (!memoryOpen) return
    const closeAndReturnFocus = (): void => {
      setMemoryOpen(false)
      memoryBtnRef.current?.focus()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAndReturnFocus()
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('.cdx-wa__memory-drawer, .cdx-wa__memory-chip')) return
      setMemoryOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [memoryOpen])
  const meta = STATUS_META[state.status]
  // Live TRANSPORT health from the bus. This is a genuinely independent signal
  // from `state.status`: the pairing status only says whether a linked session
  // exists, while channel health is driven by the bridge's liveness watchdog
  // (socket state + an authenticated round-trip probe) and its reconnect phase.
  //
  // The previous predicate also required `waHealth.status !== 'connected'` AND
  // (`connected || retrying`), which — back when health was a pure projection of
  // the pairing status — made the "linked but unhealthy" case unreachable by
  // construction: it was exactly the state that could never be observed. Now that
  // health carries transport truth, ANY non-connected health is worth showing,
  // including while the pairing status still reads "Connected".
  const waHealth = channelHealth.whatsapp
  const showHealth = Boolean(waHealth && waHealth.status !== 'connected')
  // Persistent in-view agent activity/error strip (parity with the other
  // workspaces). Errors/abnormal-stops are dismissible; a live "working" state
  // is not (it clears itself when the turn ends).
  const waTasks = tasks.filter((t) => t.workspace === 'whatsapp')
  // The point-in-time right-most turn — the current internal execution the
  // owner wants to see. Older turns are not surfaced here to avoid clutter.
  const latestWaTask = waTasks[waTasks.length - 1]
  const agentStatus = statuses['whatsapp']?.status ?? 'idle'
  const agentSignal = deriveWaAgentSignal(waTasks, agentStatus)
  const agentDismissible = agentSignal?.tone === 'error' || agentSignal?.tone === 'stopped'
  const showAgentStrip = agentSignal && !(agentDismissible && agentSignal.taskId === dismissedTask)

  const selectContact = (jid: string) => {
    setSelected(jid)
    // Otherwise a failed read shows "No messages yet", which is not the same thing.
    loadHistory(jid).catch((err) => pushToast(`Couldn't load this conversation's history: ${errorText(err, 'read failed')}`, 'error'))
  }

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const base = q
      ? contacts.filter((c) => c.name.toLowerCase().includes(q) || c.jid.includes(q))
      : contacts
    // Latest chats on top, exactly like WhatsApp — DMs and groups intermixed by
    // recency. The previous DM-above-groups partition buried a fresh group under
    // stale DMs; recency is the only ordering.
    return [...base].sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
  }, [contacts, query])

  // Stable identity: the empty case must not hand a fresh array to every
  // consumer on every render.
  const selectedMsgs = useMemo(() => (selected ? messages[selected] ?? [] : []), [selected, messages])
  // Media Library strip (Item 8): every attachment in the open chat, in
  // message order. Built ONLY from messages the view already renders — no
  // invented paths, no new IPC; the strip's thumbnails reuse WaMedia's
  // existing download path (tap to load, never auto-downloaded).
  const chatMedia = useMemo(
    () => selectedMsgs.filter((m) => m.media && m.waId),
    [selectedMsgs]
  )
  const selectedContact = selected ? contacts.find((c) => c.jid === selected) : undefined
  const msgsRef = useStickToBottom(selectedMsgs, selected)
  const openWaFile = useCallback((filePath: string) => {
    if (!hasBridge) return
    void codexa.openWorkspaceFile('whatsapp', filePath).catch((err) => {
      pushToast(`Couldn't open ${filePath}: ${errorText(err, 'open failed')}`, 'error')
    })
  }, [])

  // Which attachments may load themselves. The list is oldest-first and scrolled
  // to the bottom, so the NEWEST handful are the ones the owner is looking at;
  // those are the only ones worth fetching unprompted. A group can hold
  // hundreds of attachments and loading every one of them at once overruns the
  // IPC rate limit, which locks the whole window out for five minutes and
  // leaves every attachment in the view showing "Couldn't load". The rest wait
  // for a tap.
  const autoDownloadIds = useMemo(() => {
    const ids = new Set<string>()
    for (let i = selectedMsgs.length - 1; i >= 0 && ids.size < AUTO_DOWNLOAD_MEDIA; i--) {
      const m = selectedMsgs[i]
      if (m?.media && m.waId) ids.add(m.waId)
    }
    return ids
  }, [selectedMsgs])

  // Unlink in flight: the button waits for the bridge instead of claiming
  // success the moment it is clicked.
  const [unlinking, setUnlinking] = useState(false)

  const handleConnect = () => {
    connect()
      .then(() => {
        // Persist so the workspace auto-resumes on next launch — only once the
        // bridge accepted the request.
        void save({ whatsapp: { enabled: true } }).catch((err) =>
          swallow(err, 'ui.wa_enable_persist_failed', {}, 'warn')
        )
      })
      .catch((err) => pushToast(`Couldn't start linking: ${errorText(err, 'the bridge refused')}`, 'error'))
  }

  const handleUnlink = async () => {
    if (unlinking) return
    // Unlinking signs this computer out of WhatsApp and deletes the stored
    // session — getting it back means scanning a new QR on the phone.
    const ok = await confirmDialog({
      title: 'Unlink WhatsApp?',
      message: 'This signs Codexa out and deletes the saved session — you will need to scan a new QR code to link again.',
      confirmLabel: 'Unlink',
      danger: true
    })
    if (!ok) return
    setUnlinking(true)
    try {
      await disconnect()
    } catch (err) {
      pushToast(`Couldn't unlink WhatsApp: ${errorText(err, 'the bridge refused')}`, 'error')
      return
    } finally {
      setUnlinking(false)
    }
    setSelected(null)
    pushToast('WhatsApp unlinked', 'info')
    void save({ whatsapp: { enabled: false } }).catch((err) => swallow(err, 'ui.wa_disable_persist_failed', {}, 'warn'))
  }

  const changeAutoReply = (on: boolean) => {
    setAutoReply(on).catch((err) => pushToast(`Couldn't change auto-reply: ${errorText(err, 'the bridge refused')}`, 'error'))
  }

  const togglePaused = (jid: string, paused: boolean) => {
    setPaused(jid, paused).catch((err) =>
      pushToast(`Couldn't ${paused ? 'pause' : 'resume'} the agent here: ${errorText(err, 'the bridge refused')}`, 'error')
    )
  }

  const refreshContacts = () => {
    refresh().catch((err) => pushToast(`Couldn't refresh contacts: ${errorText(err, 'read failed')}`, 'error'))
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
              <span
                className={`cdx-wa__health cdx-wa__health--${waHealth.status}`}
                title={waHealth.detail ?? ''}
                role="status"
              >
                {waHealth.status === 'retrying' ? <Loader2 size={11} className="cdx-spin" /> : <WifiOff size={11} />}
                {waHealth.status === 'retrying' ? 'Reconnecting' : waHealth.status === 'degraded' ? 'Degraded' : 'Offline'}
                {waHealth.detail ? ` · ${waHealth.detail}` : ''}
              </span>
            )}
          </div>
        </div>
        <div className="cdx-wa__actions">
          <div className="cdx-wa__mode" role="tablist" aria-label="WhatsApp view">
            <button type="button" role="tab" aria-selected={mode === 'chats'} className={`cdx-wa__mode-tab${mode === 'chats' ? ' cdx-wa__mode-tab--on' : ''}`} onClick={() => setMode('chats')}>
              Chats
            </button>
            <button type="button" role="tab" aria-selected={mode === 'master'} className={`cdx-wa__mode-tab${mode === 'master' ? ' cdx-wa__mode-tab--on' : ''}`} onClick={() => setMode('master')}>
              Master
            </button>
          </div>
          <label className="cdx-wa__auto">
            <span>Auto-reply</span>
            <Toggle checked={state.autoReply} onChange={changeAutoReply} label="Auto-reply" />
          </label>
          {connected ? (
            <Button
              size="sm"
              variant="outline"
              leading={unlinking ? <Loader2 size={14} className="cdx-spin" /> : <LogOut size={14} />}
              onClick={() => void handleUnlink()}
              disabled={unlinking}
            >
              {unlinking ? 'Unlinking…' : 'Unlink'}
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

      {mode === 'master' ? (
        <WhatsAppMaster masterTasks={masterTasks} />
      ) : !connected ? (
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
              <button className="cdx-wa__refresh" onClick={refreshContacts} aria-label="Refresh contacts" title="Refresh">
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
                      {(() => {
                        const row = ctxUsage[c.jid]
                        // The conversation's LEDGER reading when it has one: the
                        // same calibrated context over the same usable capacity as
                        // the desktop gauge, so "85%" means "compacts now" here too.
                        // Older conversations fall back to the last raw input over
                        // the window until their next turn records a reading.
                        const ledger = row && typeof row.contextTokens === 'number' && (row.usableContext ?? 0) > 0
                        const tokens = ledger ? (row.contextTokens ?? 0) : (row?.inputTokens ?? 0)
                        const denom = ledger ? (row.usableContext ?? 0) : ctxWindow.contextKnown ? ctxWindow.contextWindow : 0
                        if (denom <= 0 || tokens <= 0) return null
                        const pct = Math.min(100, Math.round((tokens / denom) * 100))
                        const approx = ledger && row.calibrated === false ? '~' : ''
                        return (
                          <span
                            className="cdx-wa__ctx"
                            title={
                              ledger
                                ? `Context ${approx}${pct}% of the usable ${denom.toLocaleString()} tokens — compacts at 85% (${tokens.toLocaleString()} re-sent each turn)`
                                : `Context ${pct}% used, ${100 - pct}% left — ${tokens.toLocaleString()} / ${denom.toLocaleString()} tokens`
                            }
                          >
                            <span className="cdx-wa__ctx-track">
                              <span
                                className={`cdx-wa__ctx-fill ${pct >= 85 ? 'cdx-wa__ctx-fill--hot' : ''}`}
                                style={{ width: `${pct}%` }}
                              />
                            </span>
                            <span className="cdx-wa__ctx-pct">{approx}{pct}%</span>
                          </span>
                        )
                      })()}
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
                  <WaStepsRail task={latestWaTask} />
                  <WaContextPanel
                    jid={selectedContact.jid}
                    usage={ctxUsage[selectedContact.jid]}
                    contextWindow={ctxWindow.contextWindow}
                    contextKnown={ctxWindow.contextKnown}
                  />
                  <button
                    type="button"
                    className="cdx-wa__learning-chip"
                    aria-label="What Codexa has learned about this contact — opens a read-only panel"
                    aria-expanded={learningOpen}
                    onClick={() => setLearningOpen((v) => !v)}
                  >
                    <Info size={13} aria-hidden="true" />
                    <span>Learning</span>
                  </button>
                  <button
                    type="button"
                    ref={memoryBtnRef}
                    className="cdx-wa__memory-chip"
                    aria-label="Memory for this chat — opens the per-chat memory panel"
                    aria-expanded={memoryOpen}
                    onClick={() => setMemoryOpen((v) => !v)}
                  >
                    <BookOpen size={13} aria-hidden="true" />
                    <span>Memory</span>
                  </button>
                  <Button
                    size="xs"
                    variant={selectedContact.paused ? 'solid' : 'ghost'}
                    leading={selectedContact.paused ? <Play size={13} /> : <Pause size={13} />}
                    onClick={() => togglePaused(selectedContact.jid, !selectedContact.paused)}
                  >
                    {selectedContact.kind === 'group'
                      ? (selectedContact.paused ? 'Activate here' : 'Hold in group')
                      : (selectedContact.paused ? 'Resume agent' : 'Pause agent')}
                  </Button>
                </div>
                {learningOpen && selectedContact && (
                  <div
                    ref={learningDrawerRef}
                    className="cdx-wa__learning-drawer"
                    role="dialog"
                    aria-modal="true"
                    aria-label="What Codexa has learned about this contact"
                  >
                    <div className="cdx-wa__learning-head">
                      <span className="cdx-wa__learning-title">What Codexa knows about {selectedContact.name}</span>
                      <button type="button" className="cdx-wa__learning-close" aria-label="Close" onClick={() => setLearningOpen(false)}>
                        <X size={13} />
                      </button>
                    </div>
                    <div className="cdx-wa__learning-body">
                      {learningLoading && <p className="cdx-wa__learning-empty">Loading what was learned…</p>}
                      {!learningLoading && learning && (
                        <>
                          <section>
                            <h4>Profile</h4>
                            {learning.profile ? (
                              <ul className="cdx-wa__learning-list">
                                {learning.profile.name && <li><span>Name:</span>{learning.profile.name}</li>}
                                {learning.profile.callThem && <li><span>Called:</span>{learning.profile.callThem}</li>}
                                {learning.profile.relation && <li><span>Relation:</span>{learning.profile.relation}</li>}
                                {learning.profile.notes && <li><span>Notes:</span>{learning.profile.notes}</li>}
                              </ul>
                            ) : (
                              <p className="cdx-wa__learning-empty">Nothing saved yet.</p>
                            )}
                          </section>
                          <section>
                            <h4>Notes in this chat <small>(scoped to this conversation only)</small></h4>
                            {learning.notes.length === 0 ? (
                              <p className="cdx-wa__learning-empty">Nothing written yet — the proxy learns from delivered turns.</p>
                            ) : (
                              <ul className="cdx-wa__learning-list">
                                {learning.notes.map((n) => (
                                  <li key={n.id}>
                                    <span>{n.label ?? 'note'}:</span>
                                    {n.text}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </section>
                          <section>
                            <h4>Books <small>(TOC only — entries not shown)</small></h4>
                            {learning.books.length === 0 ? (
                              <p className="cdx-wa__learning-empty">No scoped books yet — the proxy writes them on first fact it learns about this person.</p>
                            ) : (
                              <ul className="cdx-wa__learning-list">
                                {learning.books.map((b) => (
                                  <li key={b.title}>
                                    <span>{b.kind}:</span>
                                    {b.title} ({b.entryCount})
                                    {b.chapters.length > 0 && (
                                      <ul className="cdx-wa__learning-sublist">
                                        {b.chapters.map((ch) => (
                                          <li key={ch.title}><em>{ch.title}</em> · {ch.entryCount}</li>
                                        ))}
                                      </ul>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </section>
                          {learning.staged && learning.staged.length > 0 && (
                            <section>
                              <h4>Pending <small>(staged by the proxy — owner decides)</small></h4>
                              <ul className="cdx-wa__learning-list">
                                {learning.staged.map((entry) => (
                                  <li key={entry.id}>
                                    <div className="cdx-wa__learning-staged-row">
                                      <div className="cdx-wa__learning-staged-meta">
                                        <span className="cdx-wa__learning-staged-tag">{entry.provenance}</span>
                                        <span className="cdx-wa__learning-staged-time">{new Date(entry.stagedAt).toLocaleString()}</span>
                                      </div>
                                      <dl className="cdx-wa__learning-staged-patch">
                                        {Object.entries(entry.patch).filter(([k]) => k !== 'scope').map(([k, v]) => (
                                          <div key={k}><dt>{k}</dt><dd>{String(v ?? '')}</dd></div>
                                        ))}
                                      </dl>
                                      <div className="cdx-wa__learning-staged-actions">
                                        <button
                                          type="button"
                                          className="cdx-wa__learning-accept"
                                          onClick={() => {
                                            acceptStagedWrite(selectedContact.jid, entry.id)
                                              .then(() => { setLearning(null); pushToast('Applied to this contact.', 'success') })
                                              .catch((err) => pushToast(`Couldn't apply: ${errorText(err, 'failed')}`, 'error'))
                                          }}
                                        >Apply</button>
                                        <button
                                          type="button"
                                          className="cdx-wa__learning-reject"
                                          onClick={() => {
                                            rejectStagedWrite(selectedContact.jid, entry.id)
                                              .then(() => { setLearning(null); pushToast('Discarded.', 'info') })
                                              .catch((err) => pushToast(`Couldn't discard: ${errorText(err, 'failed')}`, 'error'))
                                          }}
                                        >Discard</button>
                                      </div>
                                    </div>
                                  </li>
                                ))}
                              </ul>
                            </section>
                          )}
                          {learning.lastLearned ? (
                            <p className="cdx-wa__learning-meta">Last learned {new Date(learning.lastLearned).toLocaleString()}</p>
                          ) : null}
                        </>
                      )}
                      {!learningLoading && !learning && (
                        <p className="cdx-wa__learning-empty">Nothing learned yet for this chat.</p>
                      )}
                    </div>
                    <div className="cdx-wa__learning-foot">
                      <button
                        type="button"
                        className="cdx-wa__learning-forget"
                        disabled={forgetting}
                        onClick={() => {
                          void (async () => {
                            const answer = await confirmDialog({
                              title: `Forget ${selectedContact.name}?`,
                              message: `Forget everything Codexa has learned about ${selectedContact.name}?\n\nClears this chat's scoped notes and the saved profile for this person. This is irreversible.`,
                              confirmLabel: 'Forget everything',
                              danger: true
                            })
                            if (!answer) return
                            setForgetting(true)
                            try {
                              await forgetContact(selectedContact.jid)
                              setLearning(null)
                              pushToast(`Forgot everything about ${selectedContact.name}.`, 'success')
                            } catch (err) {
                              pushToast(`Couldn't forget this contact: ${errorText(err, 'failed')}`, 'error')
                            } finally {
                              setForgetting(false)
                            }
                          })()
                        }}
                      >
                        {forgetting ? 'Forgetting…' : 'Forget everything about this person'}
                      </button>
                    </div>
                  </div>
                )}
                {memoryOpen && selectedContact && (
                  <div
                    ref={memoryDrawerRef}
                    className="cdx-wa__memory-drawer"
                    role="dialog"
                    aria-modal="true"
                    aria-label={`Memory for ${selectedContact.name}`}
                  >
                    <div className="cdx-wa__memory-head">
                      <span className="cdx-wa__memory-title">Memory · {selectedContact.name}</span>
                      <button
                        type="button"
                        className="cdx-wa__memory-close"
                        aria-label="Close memory panel"
                        onClick={() => {
                          setMemoryOpen(false)
                          memoryBtnRef.current?.focus()
                        }}
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="cdx-wa__memory-body">
                      <p className="cdx-wa__memory-scope">
                        Scope: <strong>{waScopeLabel(selectedContact.jid)}</strong>
                        <span> — memory is kept separate for this {waScopeLabel(selectedContact.jid) === 'per group' ? 'group' : 'person'}.</span>
                      </p>
                      {learningLoading && <p className="cdx-wa__memory-empty">Loading memory…</p>}
                      {!learningLoading && learning && (
                        <>
                          <section>
                            <h4>Dossier facts</h4>
                            {learning.profile || learning.notes.length > 0 ? (
                              <ul className="cdx-wa__memory-list">
                                {learning.profile?.name && <li><span>Name:</span>{learning.profile.name}</li>}
                                {learning.profile?.callThem && <li><span>Called:</span>{learning.profile.callThem}</li>}
                                {learning.profile?.relation && <li><span>Relation:</span>{learning.profile.relation}</li>}
                                {learning.profile?.notes && <li><span>Notes:</span>{learning.profile.notes}</li>}
                                {learning.notes.map((n) => (
                                  <li key={n.id}>
                                    <span>{n.label ?? 'note'}:</span>
                                    {n.text}
                                  </li>
                                ))}
                              </ul>
                            ) : (
                              <p className="cdx-wa__memory-empty">No dossier facts saved yet.</p>
                            )}
                          </section>
                          <section>
                            <h4>Per-chat knowledge</h4>
                            <p className="cdx-wa__memory-empty">
                              Knowledge nodes in this chat: {knowledgeCount === null ? '—' : knowledgeCount.toLocaleString()}.
                            </p>
                          </section>
                          <section>
                            <h4>Memory-book entries</h4>
                            {learning.books.length === 0 ? (
                              <p className="cdx-wa__memory-empty">No memory books for this chat yet.</p>
                            ) : (
                              <ul className="cdx-wa__memory-list">
                                {learning.books.map((b) => (
                                  <li key={b.title}>
                                    <span>{b.kind}:</span>
                                    {b.title} ({b.entryCount})
                                    {b.chapters.length > 0 && (
                                      <ul className="cdx-wa__memory-sublist">
                                        {b.chapters.map((ch) => (
                                          <li key={ch.title}><em>{ch.title}</em> · {ch.entryCount}</li>
                                        ))}
                                      </ul>
                                    )}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </section>
                          {learning.lastLearned ? (
                            <p className="cdx-wa__memory-meta">Last learned {new Date(learning.lastLearned).toLocaleString()}</p>
                          ) : null}
                        </>
                      )}
                      {!learningLoading && !learning && (
                        <p className="cdx-wa__memory-empty">Nothing saved for this chat yet.</p>
                      )}
                    </div>
                  </div>
                )}
                {selectedContact.quarantined && (
                  <div className="cdx-wa__quarantine-banner">
                    <ShieldOff size={14} />
                    <span>
                      Auto-reply is <b>quarantined</b> for this chat after repeated turn failures poisoned its
                      context. Replies are held to protect it — take over manually below, or resume the agent to retry.
                    </span>
                  </div>
                )}
                <section className="cdx-wa__media-lib" aria-label={`Media library for ${selectedContact.name}`}>
                  <div className="cdx-wa__media-lib-head">
                    <span className="cdx-wa__media-lib-title">
                      <Images size={13} aria-hidden="true" /> Media library
                    </span>
                    <span className="cdx-wa__media-lib-count">
                      {chatMedia.length} {chatMedia.length === 1 ? 'item' : 'items'}
                    </span>
                  </div>
                  {chatMedia.length === 0 ? (
                    <p className="cdx-wa__media-lib-empty">No media in this chat yet — files Codexa saves from here will appear in this strip.</p>
                  ) : (
                    <div className="cdx-wa__media-lib-strip" role="list" aria-label="Media in this chat">
                      {chatMedia.map((m, i) => (
                        <div role="listitem" key={`${m.jid}-${m.waId}-${i}`} className="cdx-wa__media-lib-item">
                          <WaMedia
                            jid={m.jid}
                            waId={m.waId!}
                            kind={m.media!}
                            filename={m.mediaFilename}
                            autoDownload={false}
                            thumb
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </section>
                <div className="cdx-wa__msgs" ref={msgsRef}>
                  {selectedMsgs.length === 0 ? (
                    <p className="cdx-wa__empty">No messages yet in this session.</p>
                  ) : (
                    selectedMsgs.map((m, i) => {
                      const caption = mediaCaption(m)
                      const authorKind =
                        m.authorKind ??
                        (m.byAgent ? 'agent' : m.direction === 'outbound' ? 'owner' : 'contact')
                      const authorLabel =
                        authorKind === 'agent'
                          ? 'Agent'
                          : authorKind === 'owner'
                            ? 'You'
                            : authorKind === 'unknown'
                              ? 'Unknown'
                              : (m.senderName || 'Contact')
                      return (
                        <div
                          key={`${m.jid}-${m.createdAt}-${i}`}
                          className={`cdx-wa__msg ${m.direction} cdx-wa__msg--${authorKind}`}
                          data-author={authorKind}
                        >
                          <span className="cdx-wa__msg-author">{authorLabel}</span>
                          {m.quoted ? (
                            <span className="cdx-wa__msg-quote" aria-label={`Replying to ${m.quoted.senderName ?? 'an earlier message'}`}>
                              <span className="cdx-wa__msg-quote-author">{m.quoted.senderName ?? 'Quoted message'}</span>
                              <span className="cdx-wa__msg-quote-text">{m.quoted.text ?? `Message ${m.quoted.id}`}</span>
                            </span>
                          ) : null}
                          {m.media && m.waId ? (
                            <WaMedia
                              jid={m.jid}
                              waId={m.waId}
                              kind={m.media}
                              filename={m.mediaFilename}
                              autoDownload={autoDownloadIds.has(m.waId)}
                            />
                          ) : null}
                          {caption ? (
                            <span className="cdx-wa__msg-text">
                              <LinkedWaText text={caption} onOpenFile={openWaFile} />
                            </span>
                          ) : null}
                          {m.reactions && m.reactions.length > 0 ? (
                            <span
                              className="cdx-wa__msg-reactions"
                              aria-label={`Reactions: ${m.reactions.map((r) => `${r.emoji} ${r.count}`).join(', ')}`}
                            >
                              {m.reactions.map((r, ri) => (
                                <span key={`${r.emoji}-${ri}`} className="cdx-wa__msg-reaction" title={`${r.count} × ${r.emoji}`}>
                                  <span aria-hidden="true">{r.emoji}</span>
                                  <span>{r.count}</span>
                                </span>
                              ))}
                            </span>
                          ) : null}
                          <span className="cdx-wa__msg-time">{new Date(m.createdAt).toLocaleTimeString()}</span>
                        </div>
                      )
                    })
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
            {selectedContact ? (
              <WaOwnerComposer
                jid={selectedContact.jid}
                kind={selectedContact.kind === 'group' ? 'group' : 'dm'}
                name={selectedContact.name}
                agentTag={settings?.whatsapp.agentTag ?? 'jarvis'}
              />
            ) : null}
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

const MEDIA_LABEL: Record<WhatsAppMediaKind, string> = {
  image: 'Photo',
  video: 'Video',
  audio: 'Voice message',
  document: 'Document',
  sticker: 'Sticker'
}

/** Strip a bare `[image]`/`[video]`… placeholder from a media message so only a
 *  real caption (or group sender prefix) shows next to the rendered attachment.
 *  Plain text passes through; a media row with no download handle keeps its label
 *  so it still reads in the media-unaware fallback. */
function mediaCaption(m: WhatsAppMessage): string {
  if (!m.media || !m.waId) return m.text
  return m.text.replace(new RegExp(`\\s*\\[${m.media}\\]\\s*$`, 'i'), '').trim()
}

function MediaIcon({ kind }: { kind: WhatsAppMediaKind }) {
  if (kind === 'image' || kind === 'sticker') return <ImageIcon size={15} />
  if (kind === 'video') return <Film size={15} />
  if (kind === 'audio') return <Mic size={15} />
  return <FileText size={15} />
}

/**
 * A lazily-loaded WhatsApp attachment. WhatsApp media is end-to-end encrypted
 * and only pulled from the server on request, so this shows a compact chip until
 * the owner clicks to load — then it fetches (decrypt + download) through the
 * bridge and renders the image/video/audio inline, or offers a document download.
 * This is what replaces the old bare `[photo]` / `[pdf]` text with the real file.
 *
 * `autoDownload` is decided by the view, not by the row: only the handful of
 * attachments the owner is actually looking at load themselves, the rest wait
 * for a tap. A media-heavy group holds hundreds of attachments, and loading
 * every one of them at once overruns the IPC rate limit — the guard then locks
 * the whole window out for five minutes and EVERY attachment in the view goes
 * back to "Couldn't load".
 */
function WaMedia({
  jid,
  waId,
  kind,
  filename,
  autoDownload,
  thumb = false
}: {
  jid: string
  waId: string
  kind: WhatsAppMediaKind
  filename?: string
  autoDownload: boolean
  /** Compact thumbnail rendering for the Media Library strip (Item 8). */
  thumb?: boolean
}) {
  const [status, setStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle')
  const [blob, setBlob] = useState<WhatsAppMediaBlob | null>(null)
  const key = waMediaKey(jid, waId)
  // Whether THIS message's media is durably saved, from the bridge (Item 4
  // (b)): `whatsapp:media-saved` asks ukg_assets — true/false when the IPC
  // answers, null when it is unavailable (an older preload, or a failed
  // call). Null keeps the loaded-branch proxy below as fallback.
  const [saved, setSaved] = useState<boolean | null>(null)

  const load = useCallback(() => {
    if (!hasBridge || status === 'loading') return
    setStatus('loading')
    void codexa
      .whatsappDownloadMedia(jid, waId)
      .then((b) => {
        if (!b) {
          setStatus('error')
          return
        }
        putWaMedia(key, b)
        setBlob(b)
        setStatus('loaded')
      })
      .catch((err) => {
        swallow(err, 'ui.wa_media_download_failed', {}, 'warn')
        setStatus('error')
      })
  }, [jid, waId, key, status])

  // Ask the bridge once per mount whether this message's media is saved.
  // Guarded like the context-usage fetch: an older preload has no such
  // method, and a missing/failing IPC must never blank the workspace — a
  // failed call leaves `saved` null, so the loaded-branch proxy below stays
  // the fallback.
  useEffect(() => {
    if (!hasBridge || typeof codexa.whatsappMediaSaved !== 'function') return
    let alive = true
    void codexa
      .whatsappMediaSaved(jid, waId)
      .then((ok) => {
        if (alive) setSaved(ok)
      })
      .catch((err) => {
        if (!alive) return
        swallow(err, 'ui.wa_media_saved_failed', {}, 'warn')
      })
    return () => {
      alive = false
    }
  }, [jid, waId])

  // An attachment decoded earlier in this session is shown straight away: a
  // re-render (or a re-mount after the message list re-keys) must not pay for
  // the same download twice.
  useEffect(() => {
    const hit = getWaMedia(key)
    if (!hit) return
    setBlob(hit)
    setStatus('loaded')
  }, [key])

  // Auto-download so media doesn't stay un-downloaded on WhatsApp servers —
  // but only for the attachments the view marked as auto-downloadable, and only
  // when there is nothing cached to show already.
  useEffect(() => {
    if (!autoDownload || status !== 'idle') return
    if (getWaMedia(key)) return
    load()
  }, [autoDownload, key, load, status])

  if (status === 'loaded' && blob) {
    // "Saved in Codexa" (Item 4 (b)): the badge is driven by the
    // `whatsapp:media-saved` IPC — true means the ukg_assets row exists for
    // this message, false means it does not. The loaded branch is kept as
    // FALLBACK only when the IPC is unavailable (`saved === null`): a
    // download through the bridge durably stores the file (Item 2's fetchMedia),
    // so `loaded` remains the renderer's observable proof in that case — but it
    // no longer decides the badge on its own. Media that was prefetched on
    // arrival (Item 2) shows the badge from the IPC without being (re-)loaded
    // in this session. Images open full-size in the app-wide lightbox (the
    // existing image-viewer path).
    let mediaEl: ReactNode
    if (blob.kind === 'image' || blob.kind === 'sticker') {
      mediaEl = (
        <img
          className={thumb ? 'cdx-wa__media-thumb-img' : 'cdx-wa__media-img'}
          src={blob.dataUrl}
          alt={filename || MEDIA_LABEL[kind]}
          loading="lazy"
          onClick={() => openImage(blob.dataUrl)}
          title="Click to view full size"
        />
      )
    } else if (blob.kind === 'video') {
      mediaEl = <video className={thumb ? 'cdx-wa__media-thumb-video' : 'cdx-wa__media-video'} src={blob.dataUrl} controls preload="metadata" />
    } else if (blob.kind === 'audio') {
      mediaEl = <audio className={thumb ? 'cdx-wa__media-thumb-audio' : 'cdx-wa__media-audio'} src={blob.dataUrl} controls preload="metadata" />
    } else {
      mediaEl = (
        <div className="cdx-wa__media-doc-wrap" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <button
            type="button"
            className="cdx-wa__media-doc"
            onClick={() => {
              if (hasBridge) {
                void codexa.openWorkspaceFile('whatsapp', blob.name || filename || 'Document')
              }
            }}
            title="Open in right preview panel"
          >
            <FileText size={15} />
            <span className="cdx-wa__media-doc-name">{blob.name || filename || 'Document'}</span>
          </button>
          <a
            className="cdx-wa__media-doc-dl"
            href={blob.dataUrl}
            download={blob.name || filename || 'document'}
            title="Download copy"
            style={{ display: 'inline-flex', alignItems: 'center', color: 'inherit', opacity: 0.72, padding: '4px' }}
          >
            <Download size={13} />
          </a>
        </div>
      )
    }
    return (
      <>
        {mediaEl}
        {saved !== false ? (
          <span
            className="cdx-wa__media-saved"
            title="Codexa saved this file to the chat folder when it was downloaded, so it stays available even if WhatsApp no longer has it"
          >
            <CheckCircle2 size={11} aria-hidden="true" />
            Saved in Codexa
          </span>
        ) : null}
      </>
    )
  }

  return (
    <button
      className={`cdx-wa__media-btn${thumb ? ' cdx-wa__media-btn--thumb' : ''} ${status === 'error' ? 'cdx-wa__media-btn--error' : ''}`}
      onClick={load}
      disabled={status === 'loading'}
      title={filename || MEDIA_LABEL[kind]}
    >
      {status === 'loading' ? <Loader2 size={15} className="cdx-spin" /> : <MediaIcon kind={kind} />}
      <span className="cdx-wa__media-label">{status === 'error' ? 'Couldn’t load — retry' : filename || MEDIA_LABEL[kind]}</span>
      {status !== 'loading' && status !== 'error' ? <span className="cdx-wa__media-cta">Tap to view</span> : null}
      {saved === true ? (
        <span
          className="cdx-wa__media-saved"
          title="Codexa saved this file to the chat folder when it arrived, so it stays available even if WhatsApp no longer has it"
        >
          <CheckCircle2 size={11} aria-hidden="true" />
          Saved in Codexa
        </span>
      ) : null}
    </button>
  )
}
