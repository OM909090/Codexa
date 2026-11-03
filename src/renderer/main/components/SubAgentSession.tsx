import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { motion } from 'framer-motion'
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  SendHorizonal,
  FileText,
  Pencil,
  ChevronDown,
  ChevronRight
} from 'lucide-react'
import type { SwarmAgent } from '@shared/swarm'
import { useSwarm, useAgentTrace } from '../hooks/useSwarm'
import { usePromptHistory } from '../hooks/usePromptHistory'
import { foldSubAgentTrace } from '../lib/restoreTimeline'
import { Thinking, NoticeRow, Markdown } from './MessageList'
import { ToolRow } from './ToolCard'
import { listItem, listStagger } from '../lib/motion'
import { formatTokens } from '../lib/format'
import { swallow } from '@shared/swallow'
import './SubAgentSession.css'

/**
 * ONE SUBAGENT'S OWN SESSION — the drill-in panel.
 *
 * A subagent runs in its OWN context and produces its own transcript. This is the
 * surface you navigate INTO to read and steer it. It is deliberately built to
 * look and behave like the MAIN chat, not like a separate mini-view:
 *
 * • The transcript is folded into the same `TimelineItem` model the main chat
 *   uses (see foldSubAgentTrace) and rendered through the SAME components —
 *   collapsible thinking, expandable tool calls with results, and Markdown text
 *   (tables, code, lists). It used to use a bespoke flat row that showed raw text
 *   and no tool detail, which is why it "looked totally different".
 * • The COMPOSER works in every state: while running it STEERS the agent, once
 *   settled it RESUMES it (SwarmService.steer picks the path). It shows the
 *   agent's own live progress (status, steps, tokens, current tool) the way the
 *   main composer shows the workspace context gauge.
 * • Rendered by the shared MessageList (drill-in swap), so EVERY workspace gets
 *   it from one implementation. The workspace's own composer is suppressed while
 *   this is open (see useDrillIn), so there is exactly one input.
 * • BREADCRUMB `workspace / main / <agentId>` mirrors the on-disk agent data
 *   layout, so the same string locates the agent here, in its private folder, and
 *   in the shared MANIFEST.
 */

/** Persist the composer draft per agent so switching away and back loses nothing. */
function draftKey(agentId: string): string {
  return `codexa.subagentDraft.${agentId}`
}

/** Compact live progress for the agent, shown just above its composer — the
 *  drill-in's equivalent of the main composer's context gauge. */
function ProgressStrip({ agent }: { agent: SwarmAgent }) {
  const tokens = agent.tokensIn + agent.tokensOut
  const running = agent.status === 'running' || agent.status === 'queued'
  return (
    <div className="cdx-sas__progress" aria-label="Subagent progress">
      <span className={`cdx-sas__pbadge cdx-sas__pbadge--${agent.status}`}>
        {running && <Loader2 size={11} className="cdx-spin" />}
        {agent.status}
      </span>
      {agent.currentTool && running && <span className="cdx-sas__pcur">{agent.currentTool}</span>}
      {!agent.currentTool && running && agent.activity && <span className="cdx-sas__pcur">{agent.activity}</span>}
      <span className="cdx-sas__pspacer" />
      <span title="Completed loop steps">{agent.steps} steps</span>
      <span title="Tokens in / out">{formatTokens(tokens)} tok</span>
      {agent.filesRead.length > 0 && (
        <span title={agent.filesRead.join('\n')}>
          <FileText size={11} /> {agent.filesRead.length}
        </span>
      )}
      {agent.filesWritten.length > 0 && (
        <span title={agent.filesWritten.join('\n')} className="cdx-sas__stat--wrote">
          <Pencil size={11} /> {agent.filesWritten.length}
        </span>
      )}
    </div>
  )
}

export function SubAgentSession({
  agentId,
  workspace,
  onBack
}: {
  agentId: string
  /** Owning workspace — the first breadcrumb segment. */
  workspace?: string
  onBack: () => void
}) {
  const { state, traces, actions } = useSwarm()
  const trace = useAgentTrace(agentId, traces)
  const agent = useMemo(() => state.agents.find((a) => a.id === agentId), [state.agents, agentId])

  // The transcript, in the SAME model the main chat renders.
  const items = useMemo(() => foldSubAgentTrace(trace, () => `f${trace.length}`), [trace])

  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [taskOpen, setTaskOpen] = useState(false)
  const history = usePromptHistory(`subagent:${agentId}`)
  const endRef = useRef<HTMLDivElement | null>(null)

  // Restore any draft typed for this agent before navigating away.
  useEffect(() => {
    try {
      setDraft(localStorage.getItem(draftKey(agentId)) ?? '')
    } catch (err) {
      swallow(err, 'ui.subagent_draft_restore_failed', { agentId })
      setDraft('')
    }
  }, [agentId])

  // Persist the draft as it changes, so nothing typed is lost on Back/reload.
  const updateDraft = (v: string): void => {
    setDraft(v)
    try {
      if (v) localStorage.setItem(draftKey(agentId), v)
      else localStorage.removeItem(draftKey(agentId))
    } catch (err) {
      swallow(err, 'ui.subagent_draft_persist_failed', { agentId })
    }
  }

  // Follow the tail as new lines stream in.
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' })
  }, [items.length])

  // Escape returns to the master transcript — the same gesture as any drill-in.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key === 'Escape') onBack()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onBack])

  const settled = !!agent && (agent.status === 'done' || agent.status === 'failed' || agent.status === 'skipped')
  // Addressable whenever the runtime still knows this agent. A settled agent is
  // resumed rather than steered — the backend picks the path.
  const canSteer = !!agent

  const send = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || !canSteer || sending) return
    setSending(true)
    history.record(text)
    updateDraft('')
    try {
      await actions.steer(agentId, text)
    } finally {
      setSending(false)
    }
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      send().catch((err: unknown) => swallow(err, 'ui.subagent_steer_failed', { agentId }))
      return
    }
    if (!e.nativeEvent.isComposing) history.handleKeyDown(e, draft, setDraft)
  }

  const statusIcon =
    !agent ? null : agent.status === 'running' || agent.status === 'queued' ? (
      <Loader2 size={13} className="cdx-spin" />
    ) : agent.status === 'done' ? (
      <CheckCircle2 size={13} className="cdx-sas__ok" />
    ) : (
      <AlertTriangle size={13} className="cdx-sas__warn" />
    )

  return (
    <motion.section
      className="cdx-sas"
      aria-label={`Subagent ${agentId} session`}
      initial={{ opacity: 0, x: 12 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
    >
      <header className="cdx-sas__head">
        <button className="cdx-sas__back" onClick={onBack} aria-label="Back to the main session">
          <ArrowLeft size={14} />
          <span>Back</span>
        </button>
        {/* Directory-style path: identical to where this agent's files live. */}
        <nav className="cdx-sas__crumbs" aria-label="Agent path">
          <span className="cdx-sas__crumb">{workspace ?? 'workspace'}</span>
          <span className="cdx-sas__crumb-sep">/</span>
          <span className="cdx-sas__crumb">main</span>
          <span className="cdx-sas__crumb-sep">/</span>
          <span className="cdx-sas__crumb cdx-sas__crumb--self">{agentId}</span>
        </nav>
        <span className="cdx-sas__status">{statusIcon}</span>
      </header>

      {agent ? (
        <div className="cdx-sas__meta">
          <div className="cdx-sas__role">
            <Bot size={13} />
            <strong>{agent.role}</strong>
            <span className={`cdx-sas__badge cdx-sas__badge--${agent.status}`}>{agent.status}</span>
          </div>
          {/* Collapsible task prompt: collapsed by default so the transcript gets
              the room, expandable when you want the full brief. */}
          <button
            className="cdx-sas__task-toggle"
            onClick={() => setTaskOpen((v) => !v)}
            aria-expanded={taskOpen}
          >
            {taskOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span className="cdx-sas__task-label">Task</span>
            {!taskOpen && <span className="cdx-sas__task-peek">{agent.task}</span>}
          </button>
          {taskOpen && <div className="cdx-sas__task"><Markdown>{agent.task}</Markdown></div>}
          {agent.error && <p className="cdx-sas__error">{agent.error}</p>}
          {agent.summary && (
            <div className="cdx-sas__summary">
              <span className="cdx-sas__summary-label">Reported back</span>
              {/* Rendered as Markdown so structured reports (tables, code, lists,
                  headings) come through clean instead of as a wall of text. */}
              <Markdown>{agent.summary}</Markdown>
            </div>
          )}
        </div>
      ) : (
        <div className="cdx-sas__meta cdx-sas__meta--gone">
          This subagent is no longer part of the live run. Its transcript below is what was recorded.
        </div>
      )}

      <div className="cdx-sas__trace" role="log">
        {items.length === 0 ? (
          <p className="cdx-sas__empty">No transcript recorded for this subagent yet.</p>
        ) : (
          <motion.div className="cdx-sas__items" variants={listStagger} initial="hidden" animate="visible">
            {items.map((it) => (
              <motion.div key={it.id} variants={listItem}>
                <TranscriptItem item={it} />
              </motion.div>
            ))}
          </motion.div>
        )}
        <div ref={endRef} />
      </div>

      <footer className="cdx-sas__foot">
        {agent && <ProgressStrip agent={agent} />}
        {canSteer ? (
          <div className="cdx-sas__composer">
            <textarea
              className="cdx-sas__input"
              rows={1}
              placeholder={
                agent?.status === 'blocked'
                  ? 'This subagent is blocked — tell it how to proceed…'
                  : settled
                    ? `Ask ${agent?.role ?? 'this subagent'} a follow-up — this resumes it…`
                    : `Steer ${agent?.role ?? 'this subagent'}…`
              }
              value={draft}
              onChange={(e) => {
                updateDraft(e.target.value)
                history.noteEdit()
              }}
              onKeyDown={onKeyDown}
              aria-label="Message this subagent"
            />
            <button
              className="cdx-sas__send"
              onClick={() => send().catch((err: unknown) => swallow(err, 'ui.subagent_steer_failed', { agentId }))}
              disabled={!draft.trim() || sending}
              aria-label="Send to this subagent"
            >
              <SendHorizonal size={14} />
            </button>
          </div>
        ) : (
          <p className="cdx-sas__closed">
            This subagent&rsquo;s run is no longer loaded, so it cannot take new instructions. Its transcript above is
            what was recorded.
          </p>
        )}
      </footer>
    </motion.section>
  )
}

/** One transcript row, rendered by the SAME components as the main chat. */
const TranscriptItem = memo(function TranscriptItem({
  item
}: {
  item: ReturnType<typeof foldSubAgentTrace>[number]
}) {
  if (item.kind === 'thinking') return <Thinking text={item.text} />
  if (item.kind === 'tool') return <ToolRow item={item} />
  if (item.kind === 'notice') return <NoticeRow item={item} />
  // foldSubAgentTrace only ever emits thinking/tool/notice/text — a subagent
  // never nests another subagent — so anything else is text.
  if (item.kind === 'text') return <Markdown>{item.text}</Markdown>
  return null
})
