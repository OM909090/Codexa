import { memo, useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { motion } from 'framer-motion'
import { Loader2, CheckCircle2, AlertTriangle, Bot, SendHorizonal, Clock, FileCode2, ListChecks, Circle, ShieldAlert, Check, X } from 'lucide-react'
import type { ToolApprovalRequest } from '@shared/ipc'
import type { TimelineItem, TimelineTask } from '../hooks/useAgentStream'
import { useApprovals, approvalKey } from '../hooks/useApprovals'
import { previewToolInput, describeTool } from '../lib/format'
import { listItem, listStagger } from '../lib/motion'
import { openImage } from '../lib/imageViewer'
import { codexa, hasBridge } from '../lib/api'
import { WebSearchActivity } from './WebSearchActivity'
import './MessageList.css'

/** Tools rendered with the rich live web-search animation instead of a plain row. */
const WEB_SEARCH_TOOLS = new Set(['parallel_web_search', 'web_extract'])

function Thinking({ text }: { text: string }) {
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

/** File tools whose target should open in the code editor when clicked. */
const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'apply_patch', 'create_file'])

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

const ToolRow = memo(function ToolRow({
  item,
  onOpenFile
}: {
  item: Extract<TimelineItem, { kind: 'tool' }>
  onOpenFile?: (path: string) => void
}) {
  const [open, setOpen] = useState(false)
  const pending = item.result === undefined
  const { verb, target } = describeTool(item.name, item.input)
  const hasDetail = Object.keys(item.input).length > 0 || item.result !== undefined || (item.images?.length ?? 0) > 0
  const filePath = FILE_TOOLS.has(item.name) && typeof item.input.path === 'string' ? item.input.path : null
  const canOpen = Boolean(filePath && onOpenFile)

  return (
    <div className={`cdx-row cdx-row--tool ${item.isError ? 'error' : ''} ${canOpen ? 'cdx-row--openable' : ''}`}>
      <button
        className="cdx-row__line"
        onClick={() => {
          if (filePath && onOpenFile) onOpenFile(filePath)
          if (hasDetail) setOpen((v) => !v)
        }}
        aria-expanded={open}
        data-nodetail={!hasDetail && !canOpen}
        title={canOpen ? 'Open in editor' : undefined}
      >
        {pending && <Loader2 size={12} className="cdx-spin cdx-row__spin" />}
        {canOpen && !pending && <FileCode2 size={12} className="cdx-row__fileicon" />}
        <span className="cdx-row__verb">{verb}</span>
        {target && <span className="cdx-row__target">{target}</span>}
        {item.diffs.map((d, i) => (
          <span key={i} className="cdx-row__diff">
            {d.added > 0 && <span className="cdx-row__add">+{d.added}</span>}
            {d.removed > 0 && <span className="cdx-row__del">-{d.removed}</span>}
          </span>
        ))}
      </button>
      {open && (
        <div className="cdx-row__detail">
          {Object.keys(item.input).length > 0 && (
            <pre className="cdx-row__code">{previewToolInput(item.input)}</pre>
          )}
          {item.result !== undefined && item.result !== '' && (
            <pre className="cdx-row__result">{item.result}</pre>
          )}
          {item.images && item.images.length > 0 && (
            <div className="cdx-row__images">
              {item.images.map((src, i) => (
                <img
                  key={i}
                  src={src}
                  alt={`Tool output ${i + 1}`}
                  title="Click to view"
                  onClick={() => openImage(src)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
})

const SubAgentRow = memo(function SubAgentRow({ item }: { item: Extract<TimelineItem, { kind: 'subagent' }> }) {
  const [draft, setDraft] = useState('')
  const [sent, setSent] = useState(false)
  const active = item.status === 'spawned' || item.status === 'working'
  const blocked = item.status === 'blocked'
  // Steer while it works, or unblock it after a failure. Terminal states can't
  // be prompted (the subagent has already reported back to the parent).
  const canPrompt = active || blocked

  const icon =
    active ? <Loader2 size={13} className="cdx-spin cdx-sa__spin" />
      : item.status === 'completed' ? <CheckCircle2 size={13} className="cdx-sa__ok" />
        : <AlertTriangle size={13} className="cdx-sa__warn" />

  const send = (): void => {
    const text = draft.trim()
    if (!text || !hasBridge) return
    void codexa.promptSubAgent(item.subAgentId, text)
    setDraft('')
    setSent(true)
  }

  return (
    <div className={`cdx-sa cdx-sa--${item.status}`}>
      <div className="cdx-sa__line">
        <Bot size={13} className="cdx-sa__bot" />
        <span className="cdx-sa__label">Subagent</span>
        <span className="cdx-sa__role">{item.role}</span>
        <span className="cdx-sa__title">{item.title}</span>
        <span className="cdx-sa__status">{icon}</span>
      </div>
      {(item.detail || item.error) && (
        <div className="cdx-sa__detail">
          {item.error ? <span className="cdx-sa__err">{item.error}</span> : item.detail}
        </div>
      )}
      {canPrompt && (
        <div className="cdx-sa__prompt">
          <input
            className="cdx-sa__input"
            aria-label="Steer sub-agent"
            placeholder={
              sent ? 'Guidance sent — you can send more…' : blocked ? 'Tell this subagent how to proceed…' : 'Steer this subagent…'
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) send() }}
          />
          <button className="cdx-sa__send" onClick={send} disabled={!draft.trim()} aria-label="Send guidance">
            <SendHorizonal size={13} />
          </button>
        </div>
      )}
    </div>
  )
})

const TodoCard = memo(function TodoCard({ todos }: { todos: import('@shared/types').TodoItem[] }) {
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

function NoticeRow({ item }: { item: Extract<TimelineItem, { kind: 'notice' }> }) {
  return (
    <div className={`cdx-notice ${item.level === 'warn' ? 'warn' : ''}`}>
      <Clock size={12} className="cdx-notice__icon" />
      <span className="cdx-notice__text">{item.text}</span>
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

function Item({ item, onOpenFile }: { item: TimelineItem; onOpenFile?: (path: string) => void }) {
  if (item.kind === 'thinking') return <Thinking text={item.text} />
  if (item.kind === 'tool') {
    // Web search / extract get the rich live animation (real queries + ranked
    // results); every other tool keeps the compact single-line row.
    if (WEB_SEARCH_TOOLS.has(item.name)) return <WebSearchActivity item={item} />
    return <ToolRow item={item} onOpenFile={onOpenFile} />
  }
  if (item.kind === 'subagent') return <SubAgentRow item={item} />
  if (item.kind === 'notice') return <NoticeRow item={item} />
  return (
    <div className="cdx-msg__text">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // Agent-produced links: render with rel hardening. Top-level
          // navigation is already diverted to the OS browser by the window
          // navigation lockdown, so a click can't take the renderer off-app.
          a: ({ href, children }) => (
            <a href={href} title={typeof href === 'string' ? href : undefined} rel="noreferrer noopener">
              {children}
            </a>
          )
        }}
      >
        {item.text}
      </ReactMarkdown>
    </div>
  )
}

export const MessageList = memo(function MessageList({
  tasks,
  onOpenFile,
  hideTodos = false
}: {
  tasks: TimelineTask[]
  /** When set, clicking a file-tool row opens that file in the code editor. */
  onOpenFile?: (path: string) => void
  /** Suppress the inline per-task to-do card — used where a workspace pins the
   *  live plan elsewhere (the studio pins it to the top of its chat). */
  hideTodos?: boolean
}) {
  // Browser click-map staleness (§2.33): a navigation invalidated the last
  // `browser_snapshot`'s numbered `data-codexa-ref` map, so acting on a stale
  // ref would hit the wrong element. Surface a transient warning so the agent
  // (and user) know a fresh snapshot is needed first. Consumes the spine signal
  // `browser:clickmap-stale` (forwarded over the same bus/IPC path as the rest).
  const { approvals, respond } = useApprovals()
  const [clickmapStale, setClickmapStale] = useState(false)
  const staleTimer = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!hasBridge) return
    const unsub = codexa.onBrowserClickmapStale(() => {
      setClickmapStale(true)
      if (staleTimer.current !== undefined) window.clearTimeout(staleTimer.current)
      staleTimer.current = window.setTimeout(() => setClickmapStale(false), 6000)
    })
    return () => {
      unsub()
      if (staleTimer.current !== undefined) window.clearTimeout(staleTimer.current)
    }
  }, [])

  return (
    <div className="cdx-msglist">
      {clickmapStale && (
        <div className="cdx-clickmap-stale" role="status">
          <AlertTriangle size={12} />
          <span>The browser page changed — take a fresh browser_snapshot before clicking by reference.</span>
        </div>
      )}
      {tasks.map((task) => (
        <motion.section
          key={task.taskId}
          className="cdx-task"
          variants={listStagger}
          initial="hidden"
          animate="visible"
        >
          <header className="cdx-task__head">
            <span className={`cdx-task__dot ${task.status}`} />
            <span className="cdx-task__title">{task.title}</span>
          </header>
          {!hideTodos && task.todos && task.todos.length > 0 && <TodoCard todos={task.todos} />}
          <div className="cdx-task__items">
            {task.items.map((it) => {
              // A tool row awaiting approval gets its inline Allow/Cancel prompt
              // right beneath it, at the exact spot the call happened.
              const pending = it.kind === 'tool' ? approvals.get(approvalKey(task.taskId, it.toolId)) : undefined
              return (
                <motion.div key={it.id} variants={listItem}>
                  <Item item={it} onOpenFile={onOpenFile} />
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
        </motion.section>
      ))}
    </div>
  )
})
