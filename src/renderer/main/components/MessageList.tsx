import { memo, useCallback, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Loader2, CheckCircle2, AlertTriangle, Bot, SendHorizonal, Clock, ListChecks, Circle, ShieldAlert, Check, X, Mic, Undo2, RotateCcw, User, Copy, Pencil, Image as ImageIcon, History } from 'lucide-react'
import type { ToolApprovalRequest } from '@shared/ipc'
import type { TodoItem, WorkspaceId } from '@shared/types'
import type { TimelineItem, TimelineTask } from '../hooks/useAgentStream'
import { userTurnIndices as computeUserTurnIndices } from '../lib/restoreTimeline'
import type { RevertEntry } from '../hooks/useRevert'
import { useApprovals, approvalKey } from '../hooks/useApprovals'
import { useSubAgentSessions } from '../hooks/useSubAgentSessions'
import { useDrillIn, setDrillIn } from '../hooks/useDrillIn'
import { errorText } from '../lib/format'
import { listItem, listStagger } from '../lib/motion'
import { openImage } from '../lib/imageViewer'
import { composerSeed } from '../lib/composerSeed'
import { pushToast } from './Toast'
import { codexa, hasBridge } from '../lib/api'
import { SubAgentSession } from './SubAgentSession'
import { SafeMarkdown } from './SafeMarkdown'
import { MediaDeck } from './MediaBubble'
import { CompactionCheckpoint } from './CompactionCheckpoint'
import { swallow } from '@shared/swallow'
import { WebSearchActivity } from './WebSearchActivity'
import './MessageList.css'

/** Tools rendered with the rich live web-search animation instead of a plain row. */
const WEB_SEARCH_TOOLS = new Set(['parallel_web_search', 'web_extract'])

/** Clean any leaked internal steering or style blocks from prompt display. */
function sanitizePromptDisplay(raw: string): string {
  if (!raw) return ''
  let clean = raw
  // Strip "HOW <WHO> ACTUALLY WRITES IN THIS CHAT ... \n\n[New message] "
  clean = clean.replace(/^HOW [^\n]+ ACTUALLY WRITES[^\n]*\n[\s\S]*?\[New message\]\s*/i, '')
  // Strip "[New message from ...] "
  clean = clean.replace(/^\[New message from [^\]]+\]\s*/i, '')
  // Strip "[AGENT RELAY — from the ...] \n\nTASK: "
  clean = clean.replace(/^\[AGENT RELAY[^\n]*\][\s\S]*?\n\nTASK:\s*/i, '')
  return clean.trim() || raw
}

export function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="cdx-row cdx-row--think">
      <button className="cdx-row__line" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="cdx-row__verb">Thought</span>
        <span className="cdx-row__target">for a moment</span>
      </button>
      {open && <div className="cdx-row__detail cdx-row__detail--think">{text}</div>}
    </div>
  )
}

/**
 * The agent's Markdown reply block — GFM (tables, task lists), with link
 * hardening. Exported so the subagent drill-in renders its text and reports with
 * the SAME formatting as the main chat instead of raw text.
 */
export function Markdown({ children }: { children: string }) {
  // Delegates to the shared hardened renderer. This used to inline its own `a`
  // component that passed `href` through verbatim — no scheme allowlist — so a
  // `javascript:` link in a streamed reply ran in the page that holds the IPC
  // bridge. See `SafeMarkdown` for the full reasoning and the second layer.
  return <SafeMarkdown className="cdx-msg__text">{children}</SafeMarkdown>
}

/** Human labels for an abnormal task stop reason (S6: never a silent halt).
 *  Exported so other workspace surfaces (e.g. the WhatsApp agent-activity strip)
 *  render the same wording without duplicating the map. */
export const STOP_LABEL: Record<string, string> = {
  cancelled: 'Stopped — cancelled',
  error: 'Stopped — error',
  max_steps: 'Stopped — reached the step limit',
  // Extended abnormal-stop taxonomy (S6) — label-only additions. The footer
  // below already renders ANY non-`end_turn` reason via this map (with a
  // `?? 'Stopped'` fallback), so these give each specific cause a readable
  // label without touching the render logic.
  context_exhausted: 'Stopped — context exhausted',
  rate_limited: 'Stopped — rate limited',
  tool_failure: 'Stopped — tool failure',
  model_error: 'Stopped — model error',
  crashed: 'Stopped — crashed'
}

// `ToolCard` is the shared tool-call card (see `./ToolCard`); `ToolRow` stays
// as its back-compat alias so every timeline surface renders one component.
// Re-exported here so existing importers keep working; new code imports from
// `./ToolCard` directly.
import { ToolCard, ToolRow } from './ToolCard'
export { ToolCard, ToolRow }

const SubAgentRow = memo(function SubAgentRow({
  item,
  workspace,
  onOpen
}: {
  item: Extract<TimelineItem, { kind: 'subagent' }>
  /** Owning workspace, used for the directory-style identity path. */
  workspace?: string
  /** Drill into this subagent's own session. Absent ⇒ the path is inert. */
  onOpen?: (subAgentId: string) => void
}) {
  const [draft, setDraft] = useState('')
  const [sent, setSent] = useState(false)
  const [sending, setSending] = useState(false)
  const active = item.status === 'spawned' || item.status === 'working'
  const blocked = item.status === 'blocked'
  const settled = item.status === 'completed' || item.status === 'failed'

  const icon =
    active ? <Loader2 size={13} className="cdx-spin cdx-sa__spin" />
      : item.status === 'completed' ? <CheckCircle2 size={13} className="cdx-sa__ok" />
        : <AlertTriangle size={13} className="cdx-sa__warn" />

  // "Sent" only once the agent actually took the message. The input used to
  // clear and say "Sent" immediately — even when the call resolved `false`
  // (the agent was gone) or failed — so the message silently vanished.
  const send = (): void => {
    const text = draft.trim()
    if (!text || !hasBridge || sending) return
    setSending(true)
    codexa
      .steerSwarmAgent(item.subAgentId, text)
      .then((delivered) => {
        if (delivered) {
          // Keep anything typed while the call was in flight.
          setDraft((d) => (d.trim() === text ? '' : d))
          setSent(true)
        } else {
          pushToast('That subagent is no longer running — your message was not delivered.', 'error')
        }
      })
      .catch((err: unknown) => {
        swallow(err, 'ui.subagent_steer_failed', { agentId: item.subAgentId })
        pushToast(`Couldn't reach the subagent: ${errorText(err, 'send failed')}`, 'error')
      })
      .finally(() => setSending(false))
  }

  return (
    <div className={`cdx-sa cdx-sa--${item.status}`}>
      <div className="cdx-sa__line">
        <Bot size={13} className="cdx-sa__bot" />
        {/*
          DIRECTORY-STYLE IDENTITY: `<workspace>/main/<subagentId>`.
          With several subagents running at once, "Subagent · Reviewer" alone does
          not say WHICH one a row belongs to, and it does not connect the row to
          anything on disk. This path mirrors the agent data layout exactly
          (workspace → session → agents → <id>), so the label doubles as the
          location of that agent's private folder and its entries in the shared
          MANIFEST — making a run traceable from the transcript to its files.
        */}
        <button
          type="button"
          className="cdx-sa__path"
          onClick={() => onOpen?.(item.subAgentId)}
          disabled={!onOpen}
          title={
            onOpen
              ? `Open ${item.subAgentId}'s own session — its full transcript and a scoped input`
              : `${workspace ?? 'workspace'} / main / ${item.subAgentId}`
          }
        >
          <span className="cdx-sa__path-seg">{workspace ?? 'workspace'}</span>
          <span className="cdx-sa__path-sep">/</span>
          <span className="cdx-sa__path-seg">main</span>
          <span className="cdx-sa__path-sep">/</span>
          <span className="cdx-sa__path-seg cdx-sa__path-seg--self">{item.subAgentId}</span>
        </button>
        <span className="cdx-sa__role">{item.role}</span>
        <span className="cdx-sa__title">{item.title}</span>
        <span className="cdx-sa__status">{icon}</span>
      </div>
      {(item.detail || item.error) && (
        <div className="cdx-sa__detail">
          {item.error ? <span className="cdx-sa__err">{item.error}</span> : item.detail}
        </div>
      )}
      {/*
        Promptable in EVERY state. A running agent is steered at its next step
        boundary; a settled one is RESUMED with a fresh turn seeded from what it
        already established (SwarmService.steer picks the path). This used to be
        hidden for terminal states, which removed the input at exactly the moment
        the owner had finished reading the result and wanted to ask one more thing.
      */}
      <div className="cdx-sa__prompt">
        <input
          className="cdx-sa__input"
          aria-label="Message sub-agent"
          placeholder={
            sent
              ? 'Sent — you can send more…'
              : blocked
                ? 'Tell this subagent how to proceed…'
                : settled
                  ? 'Ask a follow-up — this resumes it…'
                  : 'Steer this subagent…'
          }
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) send() }}
        />
        <button className="cdx-sa__send" onClick={send} disabled={!draft.trim() || sending} aria-label="Send to sub-agent">
          <SendHorizonal size={13} />
        </button>
      </div>
    </div>
  )
})

const TodoCard = memo(function TodoCard({ todos }: { todos: TodoItem[] }) {
  const [collapsed, setCollapsed] = useState(false)
  const done = todos.filter((t) => t.status === 'completed').length
  return (
    <div className="cdx-todos">
      <button className="cdx-todos__head" onClick={() => setCollapsed((v) => !v)} aria-expanded={!collapsed}>
        <ListChecks size={13} />
        <span>To-dos</span>
        <span className="cdx-todos__count">{done}/{todos.length}</span>
      </button>
      {!collapsed && (
        <ul className="cdx-todos__list">
          {todos.map((t, i) => (
            <li key={i} className={`cdx-todos__item cdx-todos__item--${t.status}`}>
              {t.status === 'completed' ? (
                <CheckCircle2 size={13} className="cdx-todos__ic cdx-todos__ic--done" />
              ) : t.status === 'in_progress' ? (
                <Loader2 size={13} className="cdx-spin cdx-todos__ic cdx-todos__ic--now" />
              ) : (
                <Circle size={13} className="cdx-todos__ic" />
              )}
              <span className="cdx-todos__text">{t.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
})

/**
 * A MIGRATED session's handover, shown as a labelled block in the transcript.
 *
 * It is not a message from the owner (it is not rendered as one) and not a
 * reply from the agent: it is context the owner explicitly asked to be carried
 * over from another session, so it gets its own heading and its own body.
 */
export function MigrationRow({ item }: { item: Extract<TimelineItem, { kind: 'migration' }> }) {
  return (
    <div className="cdx-migration">
      <div className="cdx-migration__head">
        <History size={12} className="cdx-migration__icon" />
        <span className="cdx-migration__title">Early session summary — {item.title}</span>
        <span className="cdx-migration__source" title={item.source === 'model' ? 'Written by the model' : 'Mechanical fallback summary (the model could not write one)'}>
          {item.source === 'model' ? 'model-written' : 'fallback'}
        </span>
      </div>
      <div className="cdx-migration__body">
        <SafeMarkdown>{item.text}</SafeMarkdown>
      </div>
    </div>
  )
}

export function NoticeRow({ item }: { item: Extract<TimelineItem, { kind: 'notice' }> }) {
  return (
    <div className={`cdx-notice ${item.level === 'warn' ? 'warn' : ''}`}>
      <Clock size={12} className="cdx-notice__icon" />
      <span className="cdx-notice__text">{item.text}</span>
    </div>
  )
}

/**
 * The per-generation revert affordance in a task's footer. Rendered only for a
 * generation that actually touched files (its taskId is present in
 * `revertState`). Toggles Revert ⇄ Restore-again; conflicts (a file changed
 * after the generation) surface as a toast from the useRevert hook — nothing is
 * written in that case, so this control simply stays in its pre-revert state.
 */
function RevertControl({
  state,
  taskId,
  onRevert
}: {
  state: RevertEntry
  taskId: string
  onRevert: (taskId: string) => void
}) {
  if (state.busy) {
    return (
      <div className="cdx-task__revert" role="status">
        <Loader2 size={12} className="cdx-spin" />
        <span>{state.reverted ? 'Restoring\u2026' : 'Reverting\u2026'}</span>
      </div>
    )
  }
  if (state.reverted) {
    return (
      <div className="cdx-task__revert cdx-task__revert--done">
        <span className="cdx-task__revert-note">
          <Undo2 size={12} /> Generation reverted
        </span>
        <button
          type="button"
          className="cdx-task__revert-btn"
          onClick={() => onRevert(taskId)}
          aria-label="Re-apply this generation's file changes"
        >
          <RotateCcw size={12} /> Restore again
        </button>
      </div>
    )
  }
  return (
    <div className="cdx-task__revert">
      <button
        type="button"
        className="cdx-task__revert-btn"
        onClick={() => onRevert(taskId)}
        aria-label={
          state.incomplete
            ? "Revert this generation's file changes — warning: the snapshot is incomplete, so some changes cannot be undone"
            : "Revert this generation's file changes to their previous state"
        }
      >
        <Undo2 size={12} /> Revert
      </button>
      {/* Told BEFORE the user commits. The backend knows at capture time that a
          file was too large / unreadable to snapshot; surfacing it only in the
          after-the-fact result message meant the partial undo had already run. */}
      {state.incomplete && (
        <span className="cdx-task__revert-note cdx-task__revert-note--warn" role="note">
          <ShieldAlert size={12} /> Partial undo — some files in this run weren&rsquo;t snapshotted
        </span>
      )}
    </div>
  )
}

/**
 * Minimal inline tool-approval prompt, rendered directly under the tool row it
 * gates — the replacement for the old screen-covering modal (which the embedded
 * browser could cover). Allow / Cancel only; a cancel tells the agent the user
 * cancelled the tool call.
 */
function InlineApproval({ request, onRespond }: { request: ToolApprovalRequest; onRespond: (approved: boolean) => void }) {
  return (
    <div className={`cdx-approve-inline ${request.destructive ? 'danger' : ''}`} role="alertdialog" aria-label={`Approve ${request.toolName}`}>
      <ShieldAlert size={13} className="cdx-approve-inline__icon" />
      <span className="cdx-approve-inline__text">
        {request.reason ? request.reason : <>Allow <code>{request.toolName}</code>?</>}
      </span>
      <div className="cdx-approve-inline__actions">
        <button type="button" className="cdx-approve-inline__btn cdx-approve-inline__cancel" onClick={() => onRespond(false)}>
          <X size={12} /> Cancel
        </button>
        <button type="button" className="cdx-approve-inline__btn cdx-approve-inline__allow" onClick={() => onRespond(true)}>
          <Check size={12} /> Allow
        </button>
      </div>
    </div>
  )
}

/**
 * Copy an image (given as a data-URL) to the OS clipboard as real image data.
 * Returns false when the environment can't do it (no Clipboard `write` /
 * `ClipboardItem`, or the browser rejects the MIME type) so the caller can show
 * a clear fallback message — we never silently copy the URL instead.
 */
async function copyImageToClipboard(dataUrl: string): Promise<boolean> {
  try {
    const clip = navigator.clipboard as Clipboard & { write?: (items: ClipboardItem[]) => Promise<void> }
    if (typeof ClipboardItem === 'undefined' || typeof clip?.write !== 'function') return false
    const blob = await (await fetch(dataUrl)).blob()
    await clip.write([new ClipboardItem({ [blob.type]: blob })])
    return true
  } catch {
    return false
  }
}

/**
 * Copy plain text robustly. The async Clipboard API is tried first, but it
 * rejects in several real conditions (the document isn't focused, permission is
 * denied, or the API is absent), which is why "Copy" silently did nothing before.
 * On any failure we fall back to a hidden textarea + `execCommand('copy')`, which
 * works from a click handler regardless of focus/permission. Returns whether the
 * text actually reached the clipboard so the caller can surface an honest error.
 */
async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the execCommand path
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '0'
    ta.style.left = '0'
    ta.style.width = '1px'
    ta.style.height = '1px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

/**
 * The opening user message, rendered as a real, visually-distinct block: the
 * exact prompt text (line breaks preserved, never markdown-transformed) plus any
 * uploaded image thumbnails (aspect-ratio preserved, click to view full screen,
 * graceful error state). Long prompts are height-clamped in CSS so a 20k-char
 * paste can't dominate the transcript. A compact action row copies the ORIGINAL
 * prompt text, copies the image, or loads the message back into the composer to
 * edit + resend.
 */
function UserMessage({
  text,
  images,
  workspace,
  userTurnIndex,
  canRevert,
  taskId,
  hasFileChanges,
  onRevertFiles
}: {
  text: string
  images?: string[]
  workspace?: WorkspaceId
  /** Ordinal of this prompt among real user turns — the handle the conversation
   *  revert uses. Absent/negative ⇒ revert is not offered for this card. */
  userTurnIndex?: number
  /** Whether conversation revert is available for this workspace (bare-key chats
   *  only — channels resolve their session per-conversation, not offered here). */
  canRevert?: boolean
  taskId?: string
  hasFileChanges?: boolean
  /** Revert this generation's files. Async — the caller awaits it before it
   *  truncates the conversation, so the two never race. */
  onRevertFiles?: (taskId: string) => void | Promise<unknown>
}) {
  const [failed, setFailed] = useState<Set<number>>(() => new Set())
  const [copied, setCopied] = useState<'text' | 'image' | null>(null)
  const [reverting, setReverting] = useState(false)
  const [showConfirm, setShowConfirm] = useState(false)
  const cleanText = useMemo(() => sanitizePromptDisplay(text), [text])
  const hasText = cleanText.trim().length > 0
  const hasImages = Boolean(images && images.length > 0)
  const revertable = Boolean(canRevert && typeof userTurnIndex === 'number' && userTurnIndex >= 0)

  const flash = (which: 'text' | 'image'): void => {
    setCopied(which)
    window.setTimeout(() => setCopied((c) => (c === which ? null : c)), 1500)
  }
  const copyText = (): void => {
    // The user's ACTUAL prompt only — no metadata, ids, or UI labels. Robust copy
    // (Clipboard API → execCommand fallback) so it works even when the async
    // clipboard is unavailable or the document isn't focused.
    void copyTextToClipboard(cleanText).then((ok) => (ok ? flash('text') : pushToast('Copy failed', 'error')))
  }
  const copyImage = (): void => {
    const src = images?.[0]
    if (!src) return
    void copyImageToClipboard(src).then((ok) =>
      ok ? flash('image') : pushToast('Copy image isn\u2019t available in this environment.', 'warning')
    )
  }
  // EDIT: load the prompt back into the composer WITHOUT deleting anything — the
  // conversation and the model's context are left fully intact.
  const edit = (): void => {
    composerSeed.emit({ workspace, text: cleanText, ...(hasImages ? { images } : {}) })
  }
  // REVERT: return the prompt to the composer AND remove this turn + everything
  // after it from the transcript and the live LLM window (the model forgets it).
  // The backend truncation emits `session:history`, which rebuilds the timeline
  // without this turn; we seed the composer from the card's own text (like Edit).
  const executeRevert = (withFiles: boolean): void => {
    if (reverting || !revertable || !hasBridge) return
    setReverting(true)
    setShowConfirm(false)
    const run = async () => {
      try {
        if (withFiles && taskId && onRevertFiles) {
          await onRevertFiles(taskId)
        }
        await codexa.revertConversationTo(workspace ?? 'assistant', undefined, userTurnIndex as number)
        composerSeed.emit({ workspace, text: cleanText, ...(hasImages ? { images } : {}) })
        pushToast(withFiles ? 'Reverted conversation and restored files' : 'Reverted conversation', 'info')
      } catch (err) {
        pushToast('Revert failed', 'error')
        swallow(err, 'ui.revert_conversation_failed', { workspace }, 'warn')
      } finally {
        setReverting(false)
      }
    }
    void run()
  }

  const handleRevertClick = (): void => {
    if (hasFileChanges) {
      setShowConfirm((v) => !v)
    } else {
      executeRevert(false)
    }
  }

  // Tint the card's accent (avatar + rail) with the OWNING workspace's identity
  // colour, so a prompt reads as belonging to Code / Telegram / WhatsApp at a
  // glance. Falls back to the violet brand accent for an unscoped message.
  const accent = workspace ? `var(--cdx-ws-${workspace})` : 'var(--cdx-accent-secondary)'

  // The card and its action row are wrapped together so the controls sit UNDER
  // the card and reveal on hover/focus of the whole unit (not inside the bubble).
  return (
    <div className="cdx-usermsg-wrap">
      <div className="cdx-usermsg" style={{ ['--cdx-usermsg-accent' as string]: accent }}>
        <div className="cdx-usermsg__head">
          <span className="cdx-usermsg__avatar" aria-hidden="true">
            <User size={12} strokeWidth={2.4} />
          </span>
          <span className="cdx-usermsg__who">You</span>
        </div>
        {hasText && <div className="cdx-usermsg__text">{cleanText}</div>}
        {hasImages && (
          <div className="cdx-usermsg__images">
            {images!.map((src, i) =>
              failed.has(i) ? (
                <span key={i} className="cdx-usermsg__thumb cdx-usermsg__thumb--err" title="Image could not be loaded">
                  <AlertTriangle size={14} />
                </span>
              ) : (
                <button
                  type="button"
                  key={i}
                  className="cdx-usermsg__thumb"
                  onClick={() => openImage(src)}
                  aria-label={`Open attached image ${i + 1} full screen`}
                >
                  <img
                    src={src}
                    alt={`Attachment ${i + 1}`}
                    loading="lazy"
                    onError={() => setFailed((prev) => new Set(prev).add(i))}
                  />
                </button>
              )
            )}
          </div>
        )}
      </div>
      {/* Icon-only controls, revealed on hover, BELOW the card. */}
      <div className="cdx-usermsg__actions">
        {hasText && (
          <button type="button" className="cdx-usermsg__action" onClick={copyText} title="Copy prompt" aria-label="Copy user prompt">
            {copied === 'text' ? <Check size={14} /> : <Copy size={14} />}
          </button>
        )}
        {hasImages && (
          <button type="button" className="cdx-usermsg__action" onClick={copyImage} title="Copy attached image" aria-label="Copy attached image">
            {copied === 'image' ? <Check size={14} /> : <ImageIcon size={14} />}
          </button>
        )}
        <button type="button" className="cdx-usermsg__action" onClick={edit} title="Edit in composer (keeps the conversation)" aria-label="Edit this prompt in the composer">
          <Pencil size={14} />
        </button>
        {revertable && (
          <button
            type="button"
            className="cdx-usermsg__action cdx-usermsg__action--revert"
            onClick={handleRevertClick}
            disabled={reverting}
            title="Revert: return this prompt to the composer and remove it and everything after it — the assistant forgets those turns"
            aria-label="Revert to this prompt"
          >
            {reverting ? <Loader2 size={14} className="cdx-spin" /> : <Undo2 size={14} />}
          </button>
        )}
      </div>
      {showConfirm && (
        <div
          className="cdx-usermsg__revert-confirm"
          style={{
            margin: '8px 0 0 32px',
            padding: '10px 14px',
            borderRadius: 8,
            background: 'var(--cdx-surface-raised, rgba(30, 30, 40, 0.95))',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
            fontSize: 12
          }}
        >
          <div style={{ fontWeight: 600, marginBottom: 4, color: 'var(--cdx-text-primary)' }}>
            Revert this turn?
          </div>
          <div style={{ opacity: 0.8, marginBottom: 10, lineHeight: 1.4 }}>
            This turn modified files on disk. How would you like to revert?
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="cdx-btn"
              style={{ fontSize: 11, padding: '4px 10px', background: 'var(--cdx-danger, #ef4444)', color: '#fff' }}
              onClick={() => executeRevert(true)}
            >
              Revert with file changes
            </button>
            <button
              type="button"
              className="cdx-btn"
              style={{ fontSize: 11, padding: '4px 10px' }}
              onClick={() => executeRevert(false)}
            >
              Revert conversation only
            </button>
            <button
              type="button"
              className="cdx-btn"
              style={{ fontSize: 11, padding: '4px 10px', opacity: 0.7 }}
              onClick={() => setShowConfirm(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function Item({
  item,
  onOpenFile,
  onShowDiff,
  workspace,
  onOpenSubAgent,
  taskId
}: {
  item: TimelineItem
  onOpenFile?: (path: string, line?: number) => void
  /** Open the REAL change behind a +N / -M badge. */
  onShowDiff?: (path: string, toolId?: string) => void
  /** Owning workspace, threaded down so a subagent row can show its identity path. */
  workspace?: WorkspaceId
  /** Drill into a subagent's own session from its row. */
  onOpenSubAgent?: (subAgentId: string) => void
  taskId?: string
}) {
  if (item.kind === 'thinking') return <Thinking text={item.text} />
  if (item.kind === 'tool') {
    // Web search / extract get the rich live animation (real queries + ranked
    // results); every other tool keeps the compact single-line row.
    if (WEB_SEARCH_TOOLS.has(item.name)) return <WebSearchActivity item={item} />
    // A SUCCESSFUL `post_media` is shown by the media deck right below it — the
    // row itself would only repeat "Post media" in the transcript. A failed one
    // still shows: its message is the only record of what went wrong.
    if (item.name === 'post_media' && !item.isError) return null
    return <ToolCard item={item} onOpenFile={onOpenFile} onShowDiff={onShowDiff} taskId={taskId} />
  }
  if (item.kind === 'subagent') return <SubAgentRow item={item} workspace={workspace} onOpen={onOpenSubAgent} />
  if (item.kind === 'notice') return <NoticeRow item={item} />
  // A MIGRATED session's handover — a labelled block, not a message.
  if (item.kind === 'migration') return <MigrationRow item={item} />
  // Media the agent POSTED into the conversation — drawn inline, in the answer.
  // ONE deck per turn: the media of a turn is collected into a single grid of
  // tiles instead of stacking full-width bubbles down the transcript.
  if (item.kind === 'media')
    return <MediaDeck media={item.media} workspace={workspace} />
  // The compaction seam, marked in place with its carryover summary in a
  // dropdown — so an LLM-written summary is visible where it happened instead of
  // only inside the collapsed per-workspace context panel.
  if (item.kind === 'compaction') return <CompactionCheckpoint item={item} />
  return <Markdown>{item.text}</Markdown>
}

export const MessageList = memo(function MessageList({
  tasks,
  onOpenFile,
  onShowDiff,
  hideTodos = false,
  revertState,
  onRevert,
  turnOffset = 0
}: {
  tasks: TimelineTask[]
  /** When set, clicking a file-tool row opens that file in the code editor. */
  onOpenFile?: (path: string, line?: number) => void
  /** When set, clicking a tool card's +N/-M badge opens the REAL change. */
  onShowDiff?: (path: string, toolId?: string) => void
  /** Suppress the inline per-task to-do card — used where a workspace pins the
   *  live plan elsewhere (e.g. pinned above the chat). */
  hideTodos?: boolean
  /** Per-generation revert state keyed by taskId. A task present here is
   *  revertable (it changed files) and gets a footer Revert/Restore control. */
  revertState?: Record<string, RevertEntry>
  /** Revert (or re-apply) a generation's file changes. Absent ⇒ no control.
   *  Async: the revert is a real write, and the caller must be able to await
   *  it (the conversation revert runs right after it). */
  onRevert?: (taskId: string) => void | Promise<unknown>
  /**
   * How many user prompts were dropped off the top of the timeline.
   *
   * The conversation revert's ordinal is counted by the BACKEND across the
   * whole transcript, while the timeline keeps only the recent turns — so the
   * ordinal has to start at the number of prompts that fell off, or the
   * backend reverts the wrong turn (it truncated the session from its first
   * prompt).
   */
  turnOffset?: number
}) {
  /**
   * SUBAGENT DRILL-IN.
   *
   * Held here — in the SHARED transcript component — rather than in each
   * workspace view or the router, so every workspace gets the capability from one
   * implementation and no routing has to change. When set, this replaces the
   * master timeline with that subagent's own session (see SubAgentSession).
   *
   * Persisted per workspace so a restart (or switching away and back) returns you
   * to the agent you were reading, which is the whole point of it being a place
   * you can navigate INTO rather than a transient popover.
   */
  const workspaceId = tasks[0]?.workspace
  // Drill-in open-state lives in a SHARED store (see useDrillIn) rather than
  // local state, so the workspace view can hide its own composer while a
  // subagent is open — otherwise the subagent's scoped composer and the view's
  // master composer both render (the "conflicting input box" bug).
  const openAgent = useDrillIn(workspaceId)

  /**
   * The workspace's subagent sessions, from the database.
   *
   * Needed because a RESTORED timeline is rebuilt from persisted chat messages,
   * which contain no live agent events — so after a restart the subagents existed
   * (session row, transcript, thinking) with no way to reach them. Rendered ONLY
   * for agents that are not already present as live rows below, so a live session
   * shows each agent exactly once.
   */
  const childSessions = useSubAgentSessions(workspaceId)
  const restoredAgents = useMemo(() => {
    const live = new Set<string>()
    for (const task of tasks) {
      for (const item of task.items) if (item.kind === 'subagent') live.add(item.subAgentId)
    }
    return childSessions.filter((s) => s.agentId && !live.has(s.agentId))
  }, [childSessions, tasks])

  const openSubAgent = useCallback(
    (id: string | null): void => {
      setDrillIn(workspaceId, id)
    },
    [workspaceId]
  )
  // Browser click-map staleness (§2.33): a navigation invalidated the last
  const { approvals, respond } = useApprovals()

  // Ordinal of each task among REAL user turns — the stable handle the
  // conversation revert passes to the backend (which counts user prompts the
  // same way: role 'user' with no tool_result blocks). A task with no user
  // message (assistant-only / restored orphan) doesn't advance the count.
  //
  // The count STARTS at `turnOffset` — the number of prompts the trimmed
  // timeline has dropped — because the backend counts prompts across the WHOLE
  // transcript. Without the offset the two indexes drift, and reverting the
  // oldest visible prompt truncates the session from its first prompt.
  const userTurnIndices = useMemo(() => computeUserTurnIndices(tasks, turnOffset), [tasks, turnOffset])

  // Drilled INTO a subagent: its own session replaces the master timeline. The
  // transcript is not unmounted-and-lost — `tasks` is owned by the caller, so
  // going Back re-renders it exactly as it was, and live events keep flowing.
  if (openAgent) {
    return (
      <div className="cdx-msglist cdx-msglist--subagent">
        <SubAgentSession agentId={openAgent} workspace={workspaceId} onBack={() => openSubAgent(null)} />
      </div>
    )
  }

  return (
    <div className="cdx-msglist">
      {restoredAgents.length > 0 && (
        <section className="cdx-subroster" aria-label="Subagents from earlier in this session">
          <header className="cdx-subroster__head">
            <Bot size={12} />
            <span>Subagents</span>
            <span className="cdx-subroster__count">{restoredAgents.length}</span>
          </header>
          <ul className="cdx-subroster__list">
            {restoredAgents.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className="cdx-subroster__item"
                  onClick={() => openSubAgent(s.agentId ?? null)}
                  title={`Open ${s.agentId}'s own session — its transcript and a scoped input`}
                >
                  <span className="cdx-subroster__path">
                    <span>{s.workspace}</span>
                    <span className="cdx-subroster__sep">/</span>
                    <span>main</span>
                    <span className="cdx-subroster__sep">/</span>
                    <span className="cdx-subroster__self">{s.agentId}</span>
                  </span>
                  {s.agentRole && <span className="cdx-subroster__role">{s.agentRole}</span>}
                  <span className="cdx-subroster__title">{s.title}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {tasks.map((task, i) => (
        <motion.section
          key={task.taskId}
          className="cdx-task"
          variants={listStagger}
          initial="hidden"
          animate="visible"
        >
          <header className="cdx-task__head">
            <span className={`cdx-task__dot ${task.status}`} />
            {!(task.userText || (task.userImages && task.userImages.length)) && (
              <span className="cdx-task__title">{task.title}</span>
            )}
            {task.source === 'voice-island' && (
              <span className="cdx-task__source" title="Spoken through the hands-free voice island">
                <Mic size={11} /> Voice
              </span>
            )}
          </header>
          {(task.userText || (task.userImages && task.userImages.length)) ? (
            <UserMessage
              text={task.userText ?? task.title}
              images={task.userImages}
              workspace={task.workspace}
              userTurnIndex={userTurnIndices[i]}
              canRevert={task.workspace !== 'telegram' && task.workspace !== 'whatsapp'}
              taskId={task.taskId}
              hasFileChanges={Boolean(revertState?.[task.taskId]?.files ? Object.keys(revertState[task.taskId]!.files!).length > 0 : false)}
              onRevertFiles={onRevert}
            />
          ) : null}
          {!hideTodos && task.todos && task.todos.length > 0 && <TodoCard todos={task.todos} />}
          <div className="cdx-task__items">
            {task.items.map((it) => {
              // A tool row awaiting approval gets its inline Allow/Cancel prompt
              // right beneath it, at the exact spot the call happened.
              const pending = it.kind === 'tool' ? approvals.get(approvalKey(task.taskId, it.toolId)) : undefined
              return (
                <motion.div key={it.id} variants={listItem}>
                  <Item
                    item={it}
                    onOpenFile={onOpenFile}
                    onShowDiff={onShowDiff}
                    workspace={task.workspace}
                    onOpenSubAgent={openSubAgent}
                    taskId={task.taskId}
                  />
                  {pending && (
                    <InlineApproval request={pending} onRespond={(ok) => respond(pending.taskId, pending.toolId, ok)} />
                  )}
                </motion.div>
              )
            })}
          </div>
          {task.doneReason && task.doneReason !== 'end_turn' && (
            <div className={`cdx-task__stop cdx-task__stop--${task.doneReason}`}>
              <AlertTriangle size={12} />
              <span>{STOP_LABEL[task.doneReason] ?? 'Stopped'}</span>
            </div>
          )}
          {onRevert && revertState?.[task.taskId] && (
            <RevertControl state={revertState[task.taskId]!} taskId={task.taskId} onRevert={onRevert} />
          )}
        </motion.section>
      ))}
    </div>
  )
})
