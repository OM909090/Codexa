import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Activity, Ban, BookOpen, Bot, Check, Pause, Play, Plus, RotateCw, Search, Send, ShieldAlert, ShieldCheck, Users, X } from 'lucide-react'
import type { ChatAttachment, SessionMessage, WaArchiveQuery } from '@shared/ipc'
import { WA_MASTER_CONVERSATION_ID, type WaArchiveHit, type WaInstruction, type WaMasterSnapshot, type WaRelay, type WaWorker, type WaWorkerDetail, type WaWorkerTask } from '@shared/waMaster'
import { buildRestored, type TimelineTask } from '../lib/restoreTimeline'
import { codexa, hasBridge } from '../lib/api'
import { confirmDialog } from '../lib/confirmDialog'
import { swallow } from '@shared/swallow'
import { pushToast } from '../components/Toast'
import { MessageList } from '../components/MessageList'
import { Composer } from '../components/Composer'
import { BackgroundCommandsStrip } from '../components/BackgroundCommands'
import { deriveAgentActivity } from '../lib/agentActivity'
import { useWhatsAppMaster } from '../hooks/useWhatsAppMaster'
import { useStickToBottom } from '../hooks/useStickToBottom'
import { useProviderControls } from '../hooks/useProviderControls'
import {
  clipText,
  connectionLabel,
  connectionTone,
  eventLabel,
  filterWorkers,
  formatWhen,
  relayLabel,
  relayTone,
  workerLabel,
  workerTone,
  type Tone,
  type WorkerFilter
} from '../lib/waMasterView'
import './WhatsAppMaster.css'

type DetailTab = 'worker' | 'archive' | 'standing' | 'activity'

const FILTERS: ReadonlyArray<{ id: WorkerFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'attention', label: 'Attention' },
  { id: 'active', label: 'Active' },
  { id: 'paused', label: 'Paused' }
]

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const fireWa = (p: Promise<unknown>, tag: string): void => {
  void p.catch((err) => {
    swallow(err, tag)
    pushToast(errText(err), 'error')
  })
}

function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`cdx-wam__pill cdx-wam__pill--${tone}`}>{children}</span>
}

function Overview({ snapshot }: { snapshot: WaMasterSnapshot | null }) {
  if (!snapshot) return <header className="cdx-wam__overview">Loading the WhatsApp master…</header>
  const o = snapshot.overview
  const c = o.connection
  return (
    <header className="cdx-wam__overview" aria-label="WhatsApp master overview">
      <div className="cdx-wam__stat">
        <span className="cdx-wam__label">Connection</span>
        <Pill tone={connectionTone(c.health)}>{connectionLabel(c.health, c.status)}</Pill>
        {c.healthDetail ? <span className="cdx-wam__hint">{c.healthDetail}</span> : null}
      </div>
      <div className="cdx-wam__stat">
        <span className="cdx-wam__label">Chats</span>
        <strong>{o.contacts}</strong>
        <span className="cdx-wam__muted">contacts · {o.groups} groups</span>
      </div>
      <div className="cdx-wam__stat">
        <span className="cdx-wam__label">Workers</span>
        <strong>{o.workers.total}</strong>
        <span className="cdx-wam__muted">
          {o.workers.ready} ready · {o.workers.processing} working · {o.workers.paused} paused · {o.workers.failed} failed
        </span>
      </div>
      <div className="cdx-wam__stat">
        <span className="cdx-wam__label">Waiting for you</span>
        <strong>{o.pendingApprovals}</strong>
        <span className="cdx-wam__muted">approvals</span>
      </div>
      <div className="cdx-wam__stat">
        <span className="cdx-wam__label">Open relays</span>
        <strong>{o.openRelays}</strong>
      </div>
      <div className="cdx-wam__stat">
        <span className="cdx-wam__label">Turns handled</span>
        <strong>{o.messagesProcessed}</strong>
        <span className="cdx-wam__muted">standing v{o.globalInstructionVersion}</span>
      </div>
    </header>
  )
}

/** One chat's worker: its state, its instructions, its tasks, its activity, and the controls. */
function WorkerDetail({ worker, version, onChanged }: { worker: WaWorker; version: unknown; onChanged: () => void }) {
  const [detail, setDetail] = useState<WaWorkerDetail | null>(null)
  const [instruction, setInstruction] = useState('')
  const [task, setTask] = useState('')
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!hasBridge) return
    try {
      setDetail(await codexa.whatsappMasterWorker(worker.jid))
    } catch (err) {
      pushToast(errText(err), 'error')
    }
  }, [worker.jid])

  useEffect(() => {
    fireWa(load(), 'ui.wa_master_worker_load_failed')
  }, [load, version])

  const act = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(label)
    try {
      await fn()
      onChanged()
      await load()
    } catch (err) {
      pushToast(errText(err), 'error')
    } finally {
      setBusy(null)
    }
  }

  const w = detail?.worker ?? worker
  const chatRules = (detail?.instructions ?? []).filter((i: WaInstruction) => i.action === 'add' && i.active)
  const open = (detail?.tasks ?? []).filter((t: WaWorkerTask) => t.status === 'pending' || t.status === 'running' || t.status === 'awaiting_approval')

  return (
    <div className="cdx-wam__worker">
      <div className="cdx-wam__worker-head">
        <div>
          <div className="cdx-wam__title">{w.displayName || w.jid}</div>
          <div className="cdx-wam__muted">
            {w.kind === 'group' ? 'Group' : 'Contact'} · {w.jid}
          </div>
        </div>
        <Pill tone={workerTone(w)}>{workerLabel(w)}</Pill>
      </div>
      {w.statusDetail ? <p className="cdx-wam__hint">{w.statusDetail}</p> : null}

      <div className="cdx-wam__actions">
        <button
          type="button"
          className="cdx-wam__btn"
          disabled={busy !== null}
          onClick={() => fireWa(act(w.paused ? 'resume' : 'pause', () => codexa.whatsappMasterControl(w.jid, w.paused ? 'resume' : 'pause')), 'ui.wa_master_pause_failed')}
        >
          {w.paused ? <Play size={13} /> : <Pause size={13} />} {w.paused ? 'Resume replies' : 'Pause replies'}
        </button>
        <button
          type="button"
          className="cdx-wam__btn"
          disabled={busy !== null}
          onClick={() => {
            fireWa(
              (async () => {
                const ok = await confirmDialog(
                  `Restart ${w.displayName || 'this worker'}? Its current turn stops and its conversation session resets. The archive and memory are kept.`,
                  { title: 'Restart worker?', confirmLabel: 'Restart' }
                )
                if (!ok) return
                await act('restart', () => codexa.whatsappMasterControl(w.jid, 'restart'))
              })(),
              'ui.wa_master_restart_failed'
            )
          }}
        >
          <RotateCw size={13} /> Safe restart
        </button>
      </div>

      <dl className="cdx-wam__facts">
        <dt>Archive</dt>
        <dd>{w.historyMessages} message(s) · {w.turns} turn(s) · {w.errorCount} error(s)</dd>
        <dt>Last inbound</dt>
        <dd>
          {formatWhen(w.lastInboundAt) || 'none'}
          {w.lastInboundText ? <span className="cdx-wam__quote"> “{clipText(w.lastInboundText, 180)}”</span> : null}
        </dd>
        <dt>Last reply</dt>
        <dd>
          {formatWhen(w.lastOutboundAt) || 'none'}
          {w.lastResponse ? <span className="cdx-wam__quote"> “{clipText(w.lastResponse, 180)}”</span> : null}
        </dd>
        {w.lastError ? (
          <>
            <dt>Last error</dt>
            <dd className="cdx-wam__bad">{clipText(w.lastError, 220)}</dd>
          </>
        ) : null}
      </dl>

      <section className="cdx-wam__section">
        <h4>Instructions for this chat</h4>
        {chatRules.length === 0 ? <p className="cdx-wam__muted">None. Only the standing instructions apply.</p> : null}
        <ul className="cdx-wam__list">
          {chatRules.map((r) => (
            <li key={r.id} className="cdx-wam__row">
              <span className="cdx-wam__grow">
                v{r.version} · {r.text}
              </span>
              <button
                type="button"
                className="cdx-wam__icon"
                aria-label="Retire this instruction"
                disabled={busy !== null}
                onClick={() => fireWa(act('revoke', () => codexa.whatsappMasterRevoke(r.id)), 'ui.wa_master_revoke_failed')}
              >
                <X size={12} />
              </button>
            </li>
          ))}
        </ul>
        <form
          className="cdx-wam__inline"
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            const text = instruction.trim()
            if (!text) return
            fireWa(
              act('instruct', async () => {
                await codexa.whatsappMasterInstruct('worker', w.jid, text)
                setInstruction('')
              }),
              'ui.wa_master_instruct_failed'
            )
          }}
        >
          <input
            className="cdx-wam__input"
            value={instruction}
            maxLength={4000}
            placeholder="Add an instruction for this chat only…"
            onChange={(e) => setInstruction(e.target.value)}
          />
          <button type="submit" className="cdx-wam__btn" disabled={!instruction.trim() || busy !== null}>
            Add
          </button>
        </form>
      </section>

      <section className="cdx-wam__section">
        <h4>Assign a task to this chat&apos;s worker</h4>
        <p className="cdx-wam__hint">The worker acts in this chat from its own history. Nothing is sent to anyone else.</p>
        <form
          className="cdx-wam__inline cdx-wam__inline--top"
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            const text = task.trim()
            if (!text) return
            fireWa(
              act('assign', async () => {
                await codexa.whatsappMasterAssign(w.jid, text, 'normal')
                setTask('')
              }),
              'ui.wa_master_assign_failed'
            )
          }}
        >
          <textarea
            className="cdx-wam__input cdx-wam__textarea"
            value={task}
            maxLength={4000}
            rows={2}
            placeholder="e.g. Ask whether he has reviewed the document I sent yesterday."
            onChange={(e) => setTask(e.target.value)}
          />
          <button type="submit" className="cdx-wam__btn cdx-wam__btn--primary" disabled={!task.trim() || busy !== null}>
            <Send size={13} /> Assign
          </button>
        </form>
        {open.length > 0 ? (
          <ul className="cdx-wam__list">
            {open.map((t) => (
              <li key={t.id} className="cdx-wam__row">
                <span className="cdx-wam__grow">
                  <Pill tone={t.status === 'awaiting_approval' ? 'warn' : 'busy'}>{t.status.replace('_', ' ')}</Pill> {clipText(t.instruction, 160)}
                </span>
                <button
                  type="button"
                  className="cdx-wam__icon"
                  aria-label="Cancel this task"
                  disabled={busy !== null}
                  onClick={() => fireWa(act('cancel', () => codexa.whatsappMasterCancelTask(t.id)), 'ui.wa_master_cancel_failed')}
                >
                  <Ban size={12} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="cdx-wam__section">
        <h4>Tasks and results</h4>
        {(detail?.tasks ?? []).filter((t) => !open.includes(t)).slice(0, 8).map((t) => (
          <div key={t.id} className="cdx-wam__row cdx-wam__row--stack">
            <span>
              <Pill tone={t.status === 'completed' ? 'ok' : t.status === 'failed' ? 'bad' : 'muted'}>{t.status}</Pill>{' '}
              {clipText(t.instruction, 160)}
            </span>
            {t.result ? <span className="cdx-wam__muted">→ {clipText(t.result, 220)}</span> : null}
            {t.error ? <span className="cdx-wam__bad">✗ {clipText(t.error, 220)}</span> : null}
          </div>
        ))}
        {detail !== null && detail.tasks.length === 0 ? <p className="cdx-wam__muted">No tasks yet.</p> : null}
      </section>

      <section className="cdx-wam__section">
        <h4>How this worker is steered</h4>
        <pre className="cdx-wam__directives">{detail?.effectiveDirectives || 'No standing instructions apply.'}</pre>
      </section>

      <section className="cdx-wam__section">
        <h4>Recent events</h4>
        <EventList events={detail?.events ?? []} limit={12} />
      </section>
    </div>
  )
}

function EventList({ events, limit }: { events: Array<{ id: number; at: number; kind: string; detail: string }>; limit: number }) {
  if (events.length === 0) return <p className="cdx-wam__muted">Nothing recorded yet.</p>
  return (
    <ul className="cdx-wam__events">
      {events.slice(0, limit).map((e) => (
        <li key={e.id}>
          <span className="cdx-wam__time">{formatWhen(e.at)}</span>
          <span className="cdx-wam__event-kind">{eventLabel(e.kind)}</span>
          <span className="cdx-wam__grow">{clipText(e.detail, 200)}</span>
        </li>
      ))}
    </ul>
  )
}

function ArchivePanel() {
  const [q, setQ] = useState('')
  const [author, setAuthor] = useState<'' | 'contact' | 'owner' | 'agent'>('')
  const [media, setMedia] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [hits, setHits] = useState<WaArchiveHit[] | null>(null)
  const [busy, setBusy] = useState(false)

  const run = async (e?: FormEvent): Promise<void> => {
    e?.preventDefault()
    if (!hasBridge) return
    setBusy(true)
    try {
      const query: WaArchiveQuery = {
        limit: 60,
        ...(q.trim() ? { query: q.trim() } : {}),
        ...(author ? { author } : {}),
        ...(media ? { mediaType: media } : {}),
        ...(from ? { after: new Date(`${from}T00:00:00`).getTime() } : {}),
        ...(to ? { before: new Date(`${to}T23:59:59.999`).getTime() } : {})
      }
      setHits(await codexa.whatsappMasterArchive(query))
    } catch (err) {
      pushToast(errText(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cdx-wam__archive">
      <form className="cdx-wam__grid-form" onSubmit={(e) => fireWa(run(e), 'ui.wa_master_archive_failed')}>
        <input className="cdx-wam__input" value={q} placeholder="Search every chat: words, a name, a file…" onChange={(e) => setQ(e.target.value)} />
        <select className="cdx-wam__input" value={author} onChange={(e) => setAuthor(e.target.value as typeof author)} aria-label="Author">
          <option value="">Anyone</option>
          <option value="contact">Contacts</option>
          <option value="owner">Owner</option>
          <option value="agent">Agent</option>
        </select>
        <select className="cdx-wam__input" value={media} onChange={(e) => setMedia(e.target.value)} aria-label="Media type">
          <option value="">Any content</option>
          <option value="any">Any media</option>
          <option value="document">Documents</option>
          <option value="image">Images</option>
          <option value="video">Videos</option>
          <option value="audio">Voice / audio</option>
        </select>
        <input className="cdx-wam__input" type="date" value={from} aria-label="From date" onChange={(e) => setFrom(e.target.value)} />
        <input className="cdx-wam__input" type="date" value={to} aria-label="To date" onChange={(e) => setTo(e.target.value)} />
        <button type="submit" className="cdx-wam__btn cdx-wam__btn--primary" disabled={busy}>
          <Search size={13} /> {busy ? 'Searching…' : 'Search'}
        </button>
      </form>
      {hits === null ? (
        <p className="cdx-wam__muted">Find anything across every chat. Results name the chat, the sender and the date.</p>
      ) : hits.length === 0 ? (
        <p className="cdx-wam__muted">No matches.</p>
      ) : (
        <ul className="cdx-wam__hits">
          {hits.map((h) => (
            <li key={`${h.chatJid}:${h.id}`} className="cdx-wam__hit">
              <div className="cdx-wam__hit-meta">
                <strong>{h.chatName ?? h.chatJid}</strong>
                <span className="cdx-wam__muted">
                  {h.author === 'owner' ? 'Owner' : h.author === 'agent' ? 'Agent' : 'Contact'} · {formatWhen(h.timestamp)}
                </span>
              </div>
              <div>{h.content ? clipText(h.content, 300) : `[${h.mediaType ?? 'media'}${h.filename ? `: ${h.filename}` : ''}]`}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function StandingPanel({ instructions, onChanged }: { instructions: WaInstruction[]; onChanged: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const active = instructions.filter((i) => i.action === 'add' && i.active !== false)
  return (
    <div className="cdx-wam__standing">
      <p className="cdx-wam__hint">
        Standing instructions apply to EVERY chat&apos;s worker from its next turn. A chat&apos;s own instruction wins when the two conflict.
      </p>
      <ul className="cdx-wam__list">
        {active.length === 0 ? <li className="cdx-wam__muted">No standing instructions.</li> : null}
        {active.map((i) => (
          <li key={i.id} className="cdx-wam__row">
            <span className="cdx-wam__grow">v{i.version} · {i.text}</span>
            <button
              type="button"
              className="cdx-wam__icon"
              aria-label="Retire this instruction"
              onClick={() => {
                if (!hasBridge) return
                void codexa.whatsappMasterRevoke(i.id).then(onChanged).catch((err) => pushToast(errText(err), 'error'))
              }}
            >
              <X size={12} />
            </button>
          </li>
        ))}
      </ul>
      <form
        className="cdx-wam__inline cdx-wam__inline--top"
        onSubmit={(e) => {
          e.preventDefault()
          const body = text.trim()
          if (!body || !hasBridge) return
          setBusy(true)
          void codexa
            .whatsappMasterInstruct('all', null, body)
            .then(() => {
              setText('')
              onChanged()
            })
            .catch((err) => pushToast(errText(err), 'error'))
            .finally(() => setBusy(false))
        }}
      >
        <textarea
          className="cdx-wam__input cdx-wam__textarea"
          rows={2}
          maxLength={4000}
          value={text}
          placeholder="e.g. Keep replies short unless the contact asks for detail."
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="cdx-wam__btn cdx-wam__btn--primary" disabled={!text.trim() || busy}>
          Add for all chats
        </button>
      </form>
    </div>
  )
}

function ApprovalsPanel({ snapshot, onChanged }: { snapshot: WaMasterSnapshot | null; onChanged: () => void }) {
  const replies: WaWorkerTask[] = snapshot?.approvals ?? []
  const relays: WaRelay[] = (snapshot?.relays ?? []).filter((r) => r.status === 'awaiting_approval')
  if (replies.length === 0 && relays.length === 0) return null
  const nameOf = (jid: string): string => snapshot?.workers.find((w) => w.jid === jid)?.displayName || jid
  const decide = (fn: () => Promise<unknown>): void => {
    if (!hasBridge) return
    void fn().then(onChanged).catch((err) => pushToast(errText(err), 'error'))
  }
  return (
    <section className="cdx-wam__card cdx-wam__card--approval" aria-label="Approvals">
      <h3>
        <ShieldAlert size={14} /> Waiting for your approval ({replies.length + relays.length})
      </h3>
      {replies.map((t) => (
        <div key={t.id} className="cdx-wam__approval">
          <div className="cdx-wam__hint">
            Reply to {nameOf(t.workerJid)} held: {t.approvalReason ?? 'needs your approval'}
          </div>
          <div className="cdx-wam__draft">{clipText(t.result ?? '', 320)}</div>
          <div className="cdx-wam__actions">
            <button type="button" className="cdx-wam__btn cdx-wam__btn--primary" onClick={() => decide(() => codexa.whatsappMasterDecideReply(t.id, true))}>
              <Check size={13} /> Send it
            </button>
            <button type="button" className="cdx-wam__btn" onClick={() => decide(() => codexa.whatsappMasterDecideReply(t.id, false))}>
              <X size={13} /> Discard
            </button>
          </div>
        </div>
      ))}
      {relays.map((r) => (
        <div key={r.id} className="cdx-wam__approval">
          <div className="cdx-wam__hint">
            Request from {r.fromWorkspace} held: {r.approvalReason ?? 'needs your approval'}
          </div>
          <div className="cdx-wam__draft">{clipText(r.instruction, 320)}</div>
          <div className="cdx-wam__actions">
            <button type="button" className="cdx-wam__btn cdx-wam__btn--primary" onClick={() => decide(() => codexa.whatsappMasterDecideRelay(r.id, true))}>
              <Check size={13} /> Approve
            </button>
            <button type="button" className="cdx-wam__btn" onClick={() => decide(() => codexa.whatsappMasterDecideRelay(r.id, false))}>
              <X size={13} /> Reject
            </button>
          </div>
        </div>
      ))}
    </section>
  )
}

function RelaysPanel({ relays }: { relays: WaRelay[] }) {
  if (relays.length === 0) return null
  return (
    <section className="cdx-wam__card" aria-label="Relay activity">
      <h3>
        <Activity size={14} /> Requests from other workspaces ({relays.length})
      </h3>
      <ul className="cdx-wam__list">
        {relays.slice(0, 5).map((r) => (
          <li key={r.id} className="cdx-wam__row cdx-wam__row--stack">
            <span>
              <strong>{r.fromWorkspace}</strong> → {r.route === 'worker' ? r.recipientName || r.recipientJid || 'a chat' : 'master console'}{' '}
              <Pill tone={relayTone(r.status)}>{relayLabel(r.status)}</Pill>
            </span>
            <span className="cdx-wam__muted">{clipText(r.instruction, 140)}</span>
            {r.result ? <span className="cdx-wam__muted">→ {clipText(r.result, 160)}</span> : null}
            {r.error ? <span className="cdx-wam__bad">✗ {clipText(r.error, 160)}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  )
}

interface WaMasterSessionItem {
  id: string
  title: string
  createdAt: number
  updatedAt?: number
  messageCount?: number
}

interface WaMasterSessionBridge {
  whatsappMasterChat?: (
    text: string,
    attachments?: ChatAttachment[],
    sessionId?: string
  ) => Promise<{ taskId: string; sessionId?: string }>
  whatsappMasterSessionsList?: () => Promise<WaMasterSessionItem[]>
  whatsappMasterSessionCreate?: (title?: string) => Promise<WaMasterSessionItem>
  whatsappMasterSessionLoad?: (
    sessionId: string
  ) => Promise<{ session: WaMasterSessionItem | null; messages: SessionMessage[] }>
  whatsappMasterSessionDelete?: (sessionId: string) => Promise<{ ok: boolean }>
}

const ACTIVE_SESSION_STORAGE_KEY = 'cdx:wa-master-active-session'

export function WhatsAppMaster({ masterTasks }: { masterTasks: TimelineTask[] }) {
  const { snapshot, error, refresh } = useWhatsAppMaster()
  const provider = useProviderControls()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<WorkerFilter>('all')
  const [selected, setSelected] = useState<string | null>(null)
  const [tab, setTab] = useState<DetailTab>('worker')

  // Multi-session state & persisted history for the Master console
  const masterBridge = codexa as unknown as WaMasterSessionBridge
  const [sessions, setSessions] = useState<WaMasterSessionItem[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() => {
    try {
      return window.sessionStorage.getItem(ACTIVE_SESSION_STORAGE_KEY)
    } catch {
      return null
    }
  })
  const [persistedTasks, setPersistedTasks] = useState<TimelineTask[]>([])
  const [sessionBusy, setSessionBusy] = useState(false)
  // Track which session each live taskId was sent from so switching tabs stays isolated
  const taskSessionMapRef = useRef<Map<string, string>>(new Map())

  const refreshSessions = useCallback(async (preferredId?: string | null): Promise<void> => {
    if (!hasBridge || typeof masterBridge.whatsappMasterSessionsList !== 'function') return
    try {
      const list = await masterBridge.whatsappMasterSessionsList()
      setSessions(list)
      setActiveSessionId((prev) => {
        const candidate = preferredId !== undefined ? preferredId : prev
        if (candidate && list.some((s) => s.id === candidate)) return candidate
        return list[0]?.id ?? null
      })
    } catch (err) {
      pushToast(errText(err), 'error')
    }
  }, [masterBridge])

  // Load sessions on mount
  useEffect(() => {
    fireWa(refreshSessions(), 'ui.wa_master_sessions_load_failed')
  }, [refreshSessions])

  // Persist active session selection and load its stored messages whenever it changes
  useEffect(() => {
    try {
      if (activeSessionId) window.sessionStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, activeSessionId)
      else window.sessionStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY)
    } catch {
      // ignore storage errors
    }
    if (!hasBridge || !activeSessionId || typeof masterBridge.whatsappMasterSessionLoad !== 'function') {
      setPersistedTasks([])
      return
    }
    let alive = true
    void masterBridge
      .whatsappMasterSessionLoad(activeSessionId)
      .then((res) => {
        if (!alive) return
        let seq = 0
        const restored = buildRestored(res?.messages ?? [], 'whatsapp', () => `wa-m-${activeSessionId}-${++seq}`).map(
          (t) => ({ ...t, conversationId: WA_MASTER_CONVERSATION_ID })
        )
        setPersistedTasks(restored)
      })
      .catch((err) => {
        if (alive) pushToast(errText(err), 'error')
      })
    return () => {
      alive = false
    }
  }, [activeSessionId, masterBridge])

  // Filter live streaming masterTasks for the currently active session
  const activeLiveTasks = useMemo(() => {
    const primarySessionId = sessions[0]?.id ?? null
    return masterTasks.filter((t) => {
      if (activeSessionId && t.conversationId === `${WA_MASTER_CONVERSATION_ID}:${activeSessionId}`) {
        return true
      }
      const mapped = taskSessionMapRef.current.get(t.taskId)
      if (mapped !== undefined) {
        return mapped === activeSessionId
      }
      if (!activeSessionId) return t.conversationId === WA_MASTER_CONVERSATION_ID
      return (
        t.conversationId === WA_MASTER_CONVERSATION_ID &&
        (sessions.length <= 1 || activeSessionId === primarySessionId)
      )
    })
  }, [masterTasks, activeSessionId, sessions])

  // Cleanly merge restored persisted tasks with live streaming tasks (no duplicates / no flicker)
  const displayTasks = useMemo(() => {
    if (activeLiveTasks.length === 0) return persistedTasks
    if (persistedTasks.length === 0) return activeLiveTasks
    const liveById = new Map(activeLiveTasks.map((t) => [t.taskId, t]))
    const matchedLiveIds = new Set<string>()
    const merged = persistedTasks.map((pt) => {
      const live = liveById.get(pt.taskId)
      if (live) {
        matchedLiveIds.add(live.taskId)
        return live
      }
      return pt
    })
    const lastPersisted = merged[merged.length - 1]
    for (const lt of activeLiveTasks) {
      if (matchedLiveIds.has(lt.taskId)) continue
      if (
        lt.status !== 'running' &&
        lastPersisted &&
        lastPersisted.taskId.startsWith('wa-m-') &&
        (lastPersisted.userText ?? lastPersisted.title) === (lt.userText ?? lt.title)
      ) {
        continue
      }
      merged.push(lt)
    }
    return merged
  }, [persistedTasks, activeLiveTasks])

  const streamRef = useStickToBottom(displayTasks, activeSessionId)
  const handleOpenFile = useCallback((p: string) => {
    if (hasBridge) fireWa(codexa.openWorkspaceFile('whatsapp', p), 'ui.wa_master_open_file_failed')
  }, [])
  const workers = useMemo(() => filterWorkers(snapshot?.workers ?? [], query, filter), [snapshot, query, filter])
  const selectedWorker = snapshot?.workers.find((w) => w.jid === selected) ?? null
  const runningMaster = displayTasks.find((t) => t.status === 'running')
  const hasNotices = (snapshot?.approvals?.length ?? 0) > 0 || (snapshot?.relays?.length ?? 0) > 0

  // Refresh session list when a running master task finishes (updates auto-generated titles)
  const wasRunningRef = useRef(false)
  useEffect(() => {
    const isRunning = runningMaster !== undefined
    if (wasRunningRef.current && !isRunning) {
      fireWa(refreshSessions(), 'ui.wa_master_sessions_refresh_failed')
    }
    wasRunningRef.current = isRunning
  }, [runningMaster, refreshSessions])

  const handleCreateSession = async (): Promise<void> => {
    if (!hasBridge || sessionBusy || typeof masterBridge.whatsappMasterSessionCreate !== 'function') return
    setSessionBusy(true)
    try {
      const created = await masterBridge.whatsappMasterSessionCreate()
      setPersistedTasks([])
      setActiveSessionId(created.id)
      await refreshSessions(created.id)
    } catch (err) {
      pushToast(errText(err), 'error')
    } finally {
      setSessionBusy(false)
    }
  }

  const handleDeleteSession = async (session: WaMasterSessionItem): Promise<void> => {
    if (!hasBridge || sessionBusy || typeof masterBridge.whatsappMasterSessionDelete !== 'function') return
    const confirmed = await confirmDialog(`Delete session "${session.title || 'New chat'}"?`, {
      title: 'Delete session?',
      confirmLabel: 'Delete'
    })
    if (!confirmed) return
    setSessionBusy(true)
    try {
      const res = await masterBridge.whatsappMasterSessionDelete(session.id)
      if (!res?.ok) {
        pushToast('Could not delete session', 'error')
        return
      }
      const remaining = sessions.filter((s) => s.id !== session.id)
      const nextId = activeSessionId === session.id ? (remaining[0]?.id ?? null) : activeSessionId
      if (activeSessionId === session.id && !nextId) {
        setPersistedTasks([])
      }
      await refreshSessions(nextId)
    } catch (err) {
      pushToast(errText(err), 'error')
    } finally {
      setSessionBusy(false)
    }
  }

  const sendToMaster = (text: string, attachments?: ChatAttachment[]): void => {
    if (!hasBridge) return
    const targetSessionId = activeSessionId ?? undefined
    const call =
      typeof masterBridge.whatsappMasterChat === 'function'
        ? masterBridge.whatsappMasterChat(text, attachments, targetSessionId)
        : codexa.whatsappMasterChat(text, attachments)
    void call
      .then((res) => {
        const sid = (res as { taskId?: string; sessionId?: string })?.sessionId ?? targetSessionId
        if (res?.taskId && sid) {
          taskSessionMapRef.current.set(res.taskId, sid)
        }
        if (sid && sid !== activeSessionId) {
          setActiveSessionId(sid)
        }
        fireWa(refreshSessions(sid ?? activeSessionId), 'ui.wa_master_sessions_refresh_failed')
        fireWa(refresh(), 'ui.wa_master_refresh_failed')
      })
      .catch((err) => pushToast(errText(err), 'error'))
  }

  return (
    <div className="cdx-wam">
      <Overview snapshot={snapshot} />
      {error ? <div className="cdx-wam__error">The master could not load: {error}</div> : null}
      <div className="cdx-wam__body">
        <aside className="cdx-wam__col cdx-wam__workers" aria-label="Workers">
          <div className="cdx-wam__col-head">
            <Users size={14} /> Workers <span className="cdx-wam__muted">· one per chat</span>
          </div>
          <input className="cdx-wam__input" value={query} placeholder="Find a chat…" onChange={(e) => setQuery(e.target.value)} aria-label="Find a worker" />
          <div className="cdx-wam__filters" role="group" aria-label="Filter workers">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`cdx-wam__chip${filter === f.id ? ' cdx-wam__chip--on' : ''}`}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
          <ul className="cdx-wam__worker-list">
            {workers.length === 0 ? <li className="cdx-wam__muted">No worker matches.</li> : null}
            {workers.map((w) => (
              <li key={w.jid}>
                <button
                  type="button"
                  className={`cdx-wam__worker-row${selected === w.jid ? ' cdx-wam__worker-row--on' : ''}`}
                  onClick={() => {
                    setSelected(w.jid)
                    setTab('worker')
                  }}
                >
                  <span className={`cdx-wam__dot cdx-wam__dot--${workerTone(w)}`} aria-hidden="true" />
                  <span className="cdx-wam__grow">
                    <span className="cdx-wam__name">{w.displayName || w.jid}</span>
                    <span className="cdx-wam__muted">
                      {workerLabel(w)}
                      {w.pendingTasks ? ` · ${w.pendingTasks} open` : ''}
                      {w.lastActiveAt ? ` · ${formatWhen(w.lastActiveAt)}` : ''}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        <section className="cdx-wam__col cdx-wam__detail" aria-label="Detail">
          <div className="cdx-wam__tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'worker'} className={`cdx-wam__tab${tab === 'worker' ? ' cdx-wam__tab--on' : ''}`} onClick={() => setTab('worker')}>
              {selectedWorker ? selectedWorker.displayName || 'Worker' : 'Worker'}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'archive'} className={`cdx-wam__tab${tab === 'archive' ? ' cdx-wam__tab--on' : ''}`} onClick={() => setTab('archive')}>
              <Search size={12} /> Archive
            </button>
            <button type="button" role="tab" aria-selected={tab === 'standing'} className={`cdx-wam__tab${tab === 'standing' ? ' cdx-wam__tab--on' : ''}`} onClick={() => setTab('standing')}>
              <BookOpen size={12} /> Standing instructions
            </button>
            <button type="button" role="tab" aria-selected={tab === 'activity'} className={`cdx-wam__tab${tab === 'activity' ? ' cdx-wam__tab--on' : ''}`} onClick={() => setTab('activity')}>
              <Activity size={12} /> Activity
            </button>
          </div>
          <div className="cdx-wam__detail-body">
            {tab === 'worker' ? (
              selectedWorker ? (
                <WorkerDetail worker={selectedWorker} version={snapshot} onChanged={() => fireWa(refresh(), 'ui.wa_master_refresh_failed')} />
              ) : (
                <p className="cdx-wam__muted">Pick a chat on the left. Each chat has one persistent worker that keeps its history and memory.</p>
              )
            ) : null}
            {tab === 'archive' ? <ArchivePanel /> : null}
            {tab === 'standing' ? <StandingPanel instructions={snapshot?.globalInstructions ?? []} onChanged={() => fireWa(refresh(), 'ui.wa_master_refresh_failed')} /> : null}
            {tab === 'activity' ? <EventList events={snapshot?.events ?? []} limit={80} /> : null}
          </div>
        </section>

        <aside className="cdx-wam__col cdx-wam__console" aria-label="Master console">
          <header className="cdx-wam__console-head">
            <div className="cdx-wam__col-head">
              <ShieldCheck size={14} /> Master console
            </div>
            <span className="cdx-wam__muted">Only you read this</span>
          </header>

          {typeof masterBridge.whatsappMasterSessionsList === 'function' && (
            <div className="cdx-wam__sessions" role="tablist" aria-label="Master chat sessions">
              <div className="cdx-wam__session-strip">
                {sessions.length === 0 ? (
                  <span className="cdx-wam__session-empty">Default session</span>
                ) : (
                  sessions.map((s) => {
                    const active = s.id === activeSessionId
                    const label = s.title?.trim() || 'New chat'
                    return (
                      <div
                        key={s.id}
                        role="tab"
                        tabIndex={0}
                        aria-selected={active}
                        className={`cdx-wam__session-tab${active ? ' cdx-wam__session-tab--on' : ''}`}
                        title={label}
                        onClick={() => setActiveSessionId(s.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            setActiveSessionId(s.id)
                          }
                        }}
                      >
                        <span className="cdx-wam__session-dot" aria-hidden="true" />
                        <span className="cdx-wam__session-title">{label}</span>
                        {typeof masterBridge.whatsappMasterSessionDelete === 'function' && (
                          <button
                            type="button"
                            className="cdx-wam__session-del"
                            disabled={sessionBusy}
                            aria-label={`Delete session ${label}`}
                            title="Delete session"
                            onClick={(e) => {
                              e.stopPropagation()
                              fireWa(handleDeleteSession(s), 'ui.wa_master_delete_session_failed')
                            }}
                          >
                            <X size={11} />
                          </button>
                        )}
                      </div>
                    )
                  })
                )}
              </div>
              {typeof masterBridge.whatsappMasterSessionCreate === 'function' && (
                <button
                  type="button"
                  className="cdx-wam__session-new"
                  disabled={sessionBusy}
                  onClick={() => fireWa(handleCreateSession(), 'ui.wa_master_create_session_failed')}
                  title="New master session"
                  aria-label="New master session"
                >
                  <Plus size={13} />
                </button>
              )}
            </div>
          )}

          {hasNotices && (
            <div className="cdx-wam__console-notices">
              <ApprovalsPanel snapshot={snapshot} onChanged={() => fireWa(refresh(), 'ui.wa_master_refresh_failed')} />
              <RelaysPanel relays={snapshot?.relays ?? []} />
            </div>
          )}

          <div className="cdx-wam__chat-stream" ref={streamRef}>
            {displayTasks.length === 0 ? (
              <div className="cdx-wam__empty-chat">
                <Bot size={24} className="cdx-wam__muted" />
                <p className="cdx-wam__muted">
                  Ask the master anything: “who is waiting for me?”, “what did I promise Amit?”, “ask Rahul whether he reviewed the doc.”
                </p>
              </div>
            ) : (
              <MessageList
                tasks={displayTasks}
                onOpenFile={handleOpenFile}
              />
            )}
          </div>

          <div className="cdx-wam__composer">
            <BackgroundCommandsStrip taskId={runningMaster?.taskId} />
            <Composer
              workspace="whatsapp"
              onSend={(t, _ctx, atts) => sendToMaster(t, atts)}
              placeholder="Ask the master, or give it an instruction…"
              activity={deriveAgentActivity(runningMaster)}
              busy={runningMaster !== undefined}
              compact
              models={provider.models}
              activeModel={provider.activeModel}
              onModelChange={provider.setModel}
              effort={provider.effort}
              onEffortChange={provider.setEffort}
              supportsReasoning={provider.supportsReasoning}
              efforts={provider.efforts}
              onCancel={() => {
                if (!runningMaster || !hasBridge) return
                void codexa.cancelTask(runningMaster.taskId).catch(() => pushToast('Failed to stop the master', 'error'))
              }}
            />
          </div>
        </aside>
      </div>
    </div>
  )
}
