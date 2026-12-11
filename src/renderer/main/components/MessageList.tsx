import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Loader2, CheckCircle2, AlertTriangle, Clock, ListChecks, Circle, ShieldAlert, Check, X, Mic, Undo2, Copy, Pencil, Image as ImageIcon, History, Users, ArrowUpRight, ThumbsUp, ThumbsDown, ChevronDown, ChevronUp } from 'lucide-react'
import type { RevertResult, ToolApprovalRequest } from '@shared/ipc'
import type { TodoItem, WorkspaceId } from '@shared/types'
import type { TimelineItem, TimelineTask } from '../hooks/useAgentStream'
import { userTurnIndices as computeUserTurnIndices } from '../lib/restoreTimeline'
import type { RevertEntry } from '../hooks/useRevert'
import { useApprovals, approvalKey } from '../hooks/useApprovals'
import { openImage } from '../lib/imageViewer'
import { composerSeed } from '../lib/composerSeed'
import { feedbackKey, useMessageFeedback } from '../lib/messageFeedback'
import { formatTurnTime, markdownToPlainText } from '../lib/transcriptExport'
import { pushToast } from './Toast'
import { codexa, hasBridge } from '../lib/api'
import { SafeMarkdown } from './SafeMarkdown'
import { MediaDeck } from './MediaBubble'
import { CompactionCheckpoint } from './CompactionCheckpoint'
import { swallow } from '@shared/swallow'
import { WebSearchActivity } from './WebSearchActivity'
import { LAUNCH_COLLAB_TOOL, SPAWN_SUBAGENTS_TOOL } from '@shared/team'
import { TeamLaunchCard } from '../views/team/TeamLaunchCard'
import './MessageList.css'

/** Tools rendered with the compact collapsible web-search/fetch card. */
const WEB_SEARCH_TOOLS = new Set(['parallel_web_search', 'web_search', 'web_extract', 'web_fetch'])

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

export const Thinking = memo(function Thinking({ text }: { text: string }) {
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
})

/**
 * The agent's Markdown reply block — GFM (tables, task lists), with link
 * hardening and clickable workspace file links.
 */
export const Markdown = memo(function Markdown({
  children,
  onOpenFile
}: {
  children: string
  onOpenFile?: (path: string, line?: number) => void
}) {
  return (
    <SafeMarkdown className="cdx-msg__text" onOpenFile={onOpenFile}>
      {children}
    </SafeMarkdown>
  )
})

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
            <li key={`${t.text}-${i}`} className={`cdx-todos__item cdx-todos__item--${t.status}`}>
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
export const MigrationRow = memo(function MigrationRow({
  item,
  onOpenFile
}: {
  item: Extract<TimelineItem, { kind: 'migration' }>
  onOpenFile?: (path: string, line?: number) => void
}) {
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
        <SafeMarkdown onOpenFile={onOpenFile}>{item.text}</SafeMarkdown>
      </div>
    </div>
  )
})

export const NoticeRow = memo(function NoticeRow({ item }: { item: Extract<TimelineItem, { kind: 'notice' }> }) {
  return (
    <div className={`cdx-notice ${item.level === 'warn' ? 'warn' : ''}`}>
      <Clock size={12} className="cdx-notice__icon" />
      <span className="cdx-notice__text">{item.text}</span>
    </div>
  )
})

export const TeamUpdateRow = memo(function TeamUpdateRow({
  item,
  workspace,
  onOpenFile
}: {
  item: Extract<TimelineItem, { kind: 'team_update' }>
  workspace?: WorkspaceId
  onOpenFile?: (path: string, line?: number) => void
}) {
  const openTerritory = (): void => {
    if (!workspace) return
    window.dispatchEvent(new CustomEvent('codexa:open-territory', { detail: { teamId: item.teamId, workspace } }))
  }
  return (
    <div className="cdx-team-update">
      <div className="cdx-team-update__head">
        <Users size={12} className="cdx-team-update__icon" />
        <span className="cdx-team-update__title">Team update · {item.title}</span>
        {item.teamId && workspace && workspace !== 'whatsapp' && (
          <button type="button" className="cdx-team-update__link" onClick={openTerritory} title="Open Agent Territory">
            Territory
            <ArrowUpRight size={10} />
          </button>
        )}
      </div>
      <div className="cdx-team-update__body">
        <SafeMarkdown onOpenFile={onOpenFile}>{item.text}</SafeMarkdown>
      </div>
    </div>
  )
})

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
  } catch (err) {
    swallow(err, 'ui.copy_image_clipboard_failed')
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
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch (err) {
    swallow(err, 'ui.copy_text_clipboard_api_failed')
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
  } catch (err) {
    swallow(err, 'ui.copy_text_exec_command_failed')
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
  filesIncomplete,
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
  /** This turn has a reusable file snapshot that the single revert must apply. */
  hasFileChanges?: boolean
  /** The snapshot missed some files; warn before the combined revert commits. */
  filesIncomplete?: boolean
  /** Revert this generation's files. Async — the caller awaits it before it
   *  truncates the conversation, so the two never race. A conflict/failure stops
   *  the conversation revert so the agent does not forget still-changed files. */
  onRevertFiles?: (taskId: string) => void | Promise<RevertResult | null>
}) {
  const [failed, setFailed] = useState<Set<number>>(() => new Set())
  const [copied, setCopied] = useState<'text' | 'image' | null>(null)
  const [reverting, setReverting] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [clamped, setClamped] = useState(false)
  const textRef = useRef<HTMLDivElement>(null)
  const cleanText = useMemo(() => sanitizePromptDisplay(text), [text])
  const hasText = cleanText.trim().length > 0
  // Measure whether the 3-line clamp is actually hiding anything — the toggle
  // only appears when it is, so short prompts never get a useless "Show more".
  // Measured while collapsed only: once expanded, clientHeight equals the full
  // height by definition.
  useLayoutEffect(() => {
    if (expanded) return
    const el = textRef.current
    if (el) setClamped(el.scrollHeight > el.clientHeight + 2)
  }, [cleanText, expanded])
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
    void copyTextToClipboard(cleanText)
      .then((ok) => (ok ? flash('text') : pushToast('Copy failed', 'error')))
      .catch((err) => {
        swallow(err, 'ui.copy_prompt_failed')
        pushToast('Copy failed', 'error')
      })
  }
  const copyImage = (): void => {
    const src = images?.[0]
    if (!src) return
    void copyImageToClipboard(src)
      .then((ok) =>
        ok ? flash('image') : pushToast('Copy image isn\u2019t available in this environment.', 'warning')
      )
      .catch((err) => {
        swallow(err, 'ui.copy_image_failed')
        pushToast('Copy image failed', 'error')
      })
  }
  // EDIT: load the prompt back into the composer WITHOUT deleting anything — the
  // conversation and the model's context are left fully intact.
  const edit = (): void => {
    composerSeed.emit({ workspace, text: cleanText, ...(hasImages ? { images } : {}) })
  }
  // REVERT is ONE action now: restore the turn's file changes (when it has a
  // snapshot), then remove this prompt + everything after it from the transcript
  // and the live LLM window, and drop the prompt back into the composer.
  // A file conflict stops the whole revert — truncating the conversation while
  // the agent's file changes are still on disk would hide work from the model.
  const executeRevert = (): void => {
    if (reverting || !revertable || !hasBridge) return
    setReverting(true)
    const run = async () => {
      try {
        let restoredFiles = false
        if (hasFileChanges && taskId && onRevertFiles) {
          const res = await onRevertFiles(taskId)
          if (!res?.ok) {
            pushToast('Files could not be restored — conversation left unchanged.', 'warning', 7000)
            return
          }
          restoredFiles = res.restored.length > 0 || res.deleted.length > 0
        }
        await codexa.revertConversationTo(workspace ?? 'assistant', undefined, userTurnIndex as number)
        composerSeed.emit({ workspace, text: cleanText, ...(hasImages ? { images } : {}) })
        pushToast(restoredFiles ? 'Reverted conversation and restored files' : 'Reverted conversation', 'info')
      } catch (err) {
        pushToast('Revert failed', 'error')
        swallow(err, 'ui.revert_conversation_failed', { workspace }, 'warn')
      } finally {
        setReverting(false)
      }
    }
    void run().catch((err) => {
      swallow(err, 'ui.revert_conversation_unhandled', { workspace }, 'warn')
      setReverting(false)
    })
  }

  const handleRevertClick = executeRevert

  // Tint the card's accent (avatar + rail) with the OWNING workspace's identity
  // colour, so a prompt reads as belonging to Code / Telegram / WhatsApp at a
  // glance. Falls back to the violet brand accent for an unscoped message.
  const accent = workspace ? `var(--cdx-ws-${workspace})` : 'var(--cdx-accent-secondary)'

  // The card and its action row are wrapped together so the controls sit UNDER
  // the card and reveal on hover/focus of the whole unit (not inside the bubble).
  return (
    <div className="cdx-usermsg-wrap">
      <div className="cdx-usermsg" style={{ ['--cdx-usermsg-accent' as string]: accent }}>
        {hasImages && (
          <div className="cdx-usermsg__images">
            {images!.slice(0, 3).map((src, i) =>
              failed.has(i) ? (
                <span key={`${src.slice(0, 48)}-${i}`} className="cdx-usermsg__thumb cdx-usermsg__thumb--err" title="Image could not be loaded">
                  <AlertTriangle size={12} />
                </span>
              ) : (
                <button
                  type="button"
                  key={`${src.slice(0, 48)}-${i}`}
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
            {images!.length > 3 && (
              <span className="cdx-usermsg__more">+{images!.length - 3}</span>
            )}
          </div>
        )}
        {hasText && (
          <div ref={textRef} className={`cdx-usermsg__text${expanded ? ' cdx-usermsg__text--expanded' : ''}`}>
            {cleanText}
          </div>
        )}
        <div className="cdx-usermsg__actions">
          {(clamped || expanded) && (
            <button
              type="button"
              className="cdx-usermsg__action"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              aria-label={expanded ? 'Show less of this prompt' : 'Show full prompt'}
              title={expanded ? 'Show less' : 'Show full prompt'}
            >
              {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
          {hasText && (
            <button type="button" className="cdx-usermsg__action" onClick={copyText} title="Copy prompt" aria-label="Copy user prompt">
              {copied === 'text' ? <Check size={13} /> : <Copy size={13} />}
            </button>
          )}
          {hasImages && (
            <button type="button" className="cdx-usermsg__action" onClick={copyImage} title="Copy attached image" aria-label="Copy attached image">
              {copied === 'image' ? <Check size={13} /> : <ImageIcon size={13} />}
            </button>
          )}
          <button type="button" className="cdx-usermsg__action" onClick={edit} title="Edit in composer (keeps the conversation)" aria-label="Edit this prompt in the composer">
            <Pencil size={13} />
          </button>
          {revertable && (
            <button
              type="button"
              className="cdx-usermsg__action cdx-usermsg__action--revert"
              onClick={handleRevertClick}
              disabled={reverting}
              title={`Revert: restore this turn's file changes, return the prompt to the composer, and remove it and everything after it${filesIncomplete ? ' — warning: some files were not snapshotted' : ''}`}
              aria-label="Revert to this prompt"
            >
              {reverting ? <Loader2 size={13} className="cdx-spin" /> : <Undo2 size={13} />}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

const Item = memo(function Item({
  item,
  onOpenFile,
  onOpenMarkdownFile,
  onShowDiff,
  workspace,
  taskId
}: {
  item: TimelineItem
  onOpenFile?: (path: string, line?: number, taskId?: string) => void
  onOpenMarkdownFile?: (path: string, line?: number) => void
  /** Open the REAL change behind a +N / -M badge. */
  onShowDiff?: (path: string, toolId?: string, taskId?: string) => void
  /** Owning workspace. */
  workspace?: WorkspaceId
  taskId?: string
}) {
  if (item.kind === 'thinking') return <Thinking text={item.text} />
  if (item.kind === 'tool') {
    const safeName = typeof item.name === 'string' ? item.name : ''
    if ((safeName === SPAWN_SUBAGENTS_TOOL || safeName === LAUNCH_COLLAB_TOOL) && workspace) {
      return <TeamLaunchCard item={item} workspace={workspace} taskId={taskId} />
    }
    if (WEB_SEARCH_TOOLS.has(safeName)) return <WebSearchActivity item={item} />
    if (safeName === 'post_media' && !item.isError) return null
    return <ToolCard item={item} onOpenFile={onOpenFile} onShowDiff={onShowDiff} taskId={taskId} />
  }
  if (item.kind === 'notice') return <NoticeRow item={item} />
  if (item.kind === 'migration') return <MigrationRow item={item} onOpenFile={onOpenMarkdownFile} />
  if (item.kind === 'team_update') return <TeamUpdateRow item={item} workspace={workspace} onOpenFile={onOpenMarkdownFile} />
  if (item.kind === 'media') return <MediaDeck media={item.media} workspace={workspace} />
  if (item.kind === 'compaction') return <CompactionCheckpoint item={item} />
  return <Markdown onOpenFile={onOpenMarkdownFile}>{item.text}</Markdown>
})

/**
 * Per-agent-turn actions, rendered under a turn's items: copy the reply as
 * plain text or as Markdown, and rate the turn. Only renders when the turn
 * actually has reply text — tool-only turns get no row. Feedback is local
 * (see `lib/messageFeedback.ts`): tapping the same thumb again clears it.
 */
function AgentTurnActions({ task, sessionId }: { task: TimelineTask; sessionId?: string | null }) {
  const replyText = useMemo(
    () =>
      task.items
        .filter((i): i is Extract<TimelineItem, { kind: 'text' }> => i.kind === 'text')
        .map((i) => i.text)
        .join('\n\n'),
    [task.items]
  )
  const [feedback, toggleFeedback] = useMessageFeedback(sessionId)
  const [copied, setCopied] = useState<'text' | 'markdown' | null>(null)
  const value = feedback[feedbackKey(sessionId, task.taskId)]

  if (!replyText.trim()) return null

  const flash = (which: 'text' | 'markdown'): void => {
    setCopied(which)
    window.setTimeout(() => setCopied((c) => (c === which ? null : c)), 1500)
  }
  const copyReply = (): void => {
    void copyTextToClipboard(markdownToPlainText(replyText))
      .then((ok) => (ok ? flash('text') : pushToast('Copy failed', 'error')))
      .catch((err) => {
        swallow(err, 'ui.copy_reply_failed')
        pushToast('Copy failed', 'error')
      })
  }
  const copyMarkdown = (): void => {
    void copyTextToClipboard(replyText)
      .then((ok) => (ok ? flash('markdown') : pushToast('Copy failed', 'error')))
      .catch((err) => {
        swallow(err, 'ui.copy_markdown_failed')
        pushToast('Copy failed', 'error')
      })
  }

  return (
    <div className="cdx-task__actions" aria-label="Reply actions">
      <button type="button" className="cdx-task__action" onClick={copyReply} aria-label="Copy reply as plain text">
        {copied === 'text' ? <Check size={13} /> : <Copy size={13} />}
        <span>{copied === 'text' ? 'Copied' : 'Copy'}</span>
      </button>
      <button type="button" className="cdx-task__action" onClick={copyMarkdown} aria-label="Copy reply as Markdown">
        {copied === 'markdown' ? <Check size={13} /> : <Copy size={13} />}
        <span>{copied === 'markdown' ? 'Copied' : 'Copy Markdown'}</span>
      </button>
      <span className="cdx-task__actions-sep" aria-hidden />
      <button
        type="button"
        className={`cdx-task__action cdx-task__action--feedback${value === 'up' ? ' cdx-task__action--active' : ''}`}
        onClick={() => toggleFeedback(task.taskId, 'up')}
        aria-pressed={value === 'up'}
        aria-label="This reply was helpful"
      >
        <ThumbsUp size={13} />
        <span>Helpful</span>
      </button>
      <button
        type="button"
        className={`cdx-task__action cdx-task__action--feedback${value === 'down' ? ' cdx-task__action--active' : ''}`}
        onClick={() => toggleFeedback(task.taskId, 'down')}
        aria-pressed={value === 'down'}
        aria-label="This reply was not helpful"
      >
        <ThumbsDown size={13} />
        <span>Not helpful</span>
      </button>
    </div>
  )
}

/**
 * Memoized single-task turn block.
 *
 * Isolating each turn in `React.memo` means streaming a token into the active
 * turn ONLY re-renders that single turn — earlier completed turns skip
 * reconciliation and Markdown parsing completely.
 */
const TaskSection = memo(function TaskSection({
  task,
  userTurnIndex,
  hideTodos,
  revertEntry,
  onRevert,
  onOpenFile,
  onShowDiff,
  approvals,
  respond,
  sessionId
}: {
  task: TimelineTask
  userTurnIndex: number
  hideTodos: boolean
  revertEntry: RevertEntry | undefined
  onRevert?: (taskId: string) => void | Promise<RevertResult | null>
  onOpenFile?: (path: string, line?: number, taskId?: string) => void
  onShowDiff?: (path: string, toolId?: string, taskId?: string) => void
  approvals: Map<string, ToolApprovalRequest>
  respond: (taskId: string, toolId: string, approved: boolean) => void
  /** Shown session, for per-turn feedback keys — absent in drill-ins and other
   *  transcript surfaces that render tasks without a session context. */
  sessionId?: string | null
}) {
  // Stable per-task callback forwarding `task.taskId` so CodeWorkspace resolves
  // relative paths against the exact project root that ran this turn.
  const openMarkdownFile = useCallback(
    (path: string, line?: number) => {
      onOpenFile?.(path, line, task.taskId)
    },
    [onOpenFile, task.taskId]
  )
  const markdownOpenHandler = onOpenFile ? openMarkdownFile : undefined
  const isSettled = task.status !== 'running'

  return (
    <section className={`cdx-task${isSettled ? ' cdx-task--settled' : ''}`}>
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
        {task.source === 'team-update' && (
          <span className="cdx-task__source" title="Automated progress report from subagents">
            <Users size={11} /> Subagent Report
          </span>
        )}
        {task.createdAt !== undefined && (
          <time className="cdx-task__meta" dateTime={new Date(task.createdAt).toISOString()}>
            {formatTurnTime(task.createdAt)}
          </time>
        )}
        {task.model && (
          <span className="cdx-task__meta cdx-task__meta--model" title={`Model: ${task.model}`}>
            {task.model}
          </span>
        )}
      </header>
      {task.source === 'team-update' ? (
        <div className="cdx-team-update-banner">
          <div className="cdx-team-update-banner__head">
            <Users size={12} />
            <span>Subagent progress report</span>
          </div>
          <div className="cdx-team-update-banner__body">
            <SafeMarkdown onOpenFile={markdownOpenHandler}>{task.userText ?? task.title}</SafeMarkdown>
          </div>
        </div>
      ) : (task.userText || (task.userImages && task.userImages.length)) ? (
        <UserMessage
          text={task.userText ?? task.title}
          images={task.userImages}
          workspace={task.workspace}
          userTurnIndex={userTurnIndex}
          canRevert={task.workspace !== 'telegram' && task.workspace !== 'whatsapp'}
          taskId={task.taskId}
          hasFileChanges={(revertEntry?.fileCount ?? 0) > 0 && !revertEntry?.reverted}
          filesIncomplete={revertEntry?.incomplete}
          onRevertFiles={onRevert}
        />
      ) : null}
      {!hideTodos && task.todos && task.todos.length > 0 && <TodoCard todos={task.todos} />}
      <div className="cdx-task__items">
        {task.items.map((it) => {
          const pending = it.kind === 'tool' ? approvals.get(approvalKey(task.taskId, it.toolId)) : undefined
          return (
            <div key={it.id} className="cdx-task__item">
              <Item
                item={it}
                onOpenFile={onOpenFile}
                onOpenMarkdownFile={markdownOpenHandler}
                onShowDiff={onShowDiff}
                workspace={task.workspace}
                taskId={task.taskId}
              />
              {pending && (
                <InlineApproval request={pending} onRespond={(ok) => respond(pending.taskId, pending.toolId, ok)} />
              )}
            </div>
          )
        })}
      </div>
      <AgentTurnActions task={task} sessionId={sessionId} />
      {task.doneReason && task.doneReason !== 'end_turn' && (
        <div className={`cdx-task__stop cdx-task__stop--${task.doneReason}`}>
          <AlertTriangle size={12} />
          <span>{STOP_LABEL[task.doneReason] ?? 'Stopped'}</span>
        </div>
      )}
    </section>
  )
})

export const MessageList = memo(function MessageList({
  tasks,
  onOpenFile,
  onShowDiff,
  hideTodos = false,
  revertState,
  onRevert,
  turnOffset = 0,
  sessionId
}: {
  tasks: TimelineTask[]
  /** When set, clicking a file-tool row or file link opens that file in the viewer/editor. */
  onOpenFile?: (path: string, line?: number, taskId?: string) => void
  /** When set, clicking a tool card's +N/-M badge opens the REAL change. */
  onShowDiff?: (path: string, toolId?: string, taskId?: string) => void
  /** Suppress the inline per-task to-do card — used where a workspace pins the
   *  live plan elsewhere (e.g. pinned above the chat). */
  hideTodos?: boolean
  /** Per-generation revert state keyed by taskId — used by the prompt-level
   *  button to know whether this turn also needs its files restored. */
  revertState?: Record<string, RevertEntry>
  /** Restore this generation's file changes. Absent ⇒ conversation-only revert. */
  onRevert?: (taskId: string) => void | Promise<RevertResult | null>
  /** How many user prompts were dropped off the top of the timeline. */
  turnOffset?: number
  /** Shown session id, for per-turn feedback keys. Optional — transcript
   *  surfaces without a session context render feedback keyed by task id. */
  sessionId?: string | null
}) {
  const { approvals, respond } = useApprovals()
  const userTurnIndices = useMemo(() => computeUserTurnIndices(tasks, turnOffset), [tasks, turnOffset])

  return (
    <div className="cdx-msglist">
      {tasks.map((task, i) => (
        <TaskSection
          key={task.taskId}
          task={task}
          userTurnIndex={userTurnIndices[i] ?? -1}
          hideTodos={hideTodos}
          revertEntry={revertState?.[task.taskId]}
          onRevert={onRevert}
          onOpenFile={onOpenFile}
          onShowDiff={onShowDiff}
          approvals={approvals}
          respond={respond}
          sessionId={sessionId}
        />
      ))}
    </div>
  )
})
