import { useEffect, useMemo, useRef, useState } from 'react'
import { ListTree, X } from 'lucide-react'
import type { TimelineItem, TimelineTask } from '../hooks/useAgentStream'

/**
 * The "Steps rail": the owner-only, desktop-only list of the internal tool-call
 * steps the WhatsApp agent performed while preparing the visible reply.
 *
 * KNOWN LIMITATION (tracked for P3): the timeline tasks carry `workspace` but no
 * `conversationId`, so the rail cannot filter to the CURRENTLY-SELECTED thread.
 * It shows the newest WhatsApp turn (tasks[`latest`]) — normally the one the
 * owner wants to inspect, but a different thread's turn in flight can appear in
 * the selected chat's header until that turn lands. Pinning requires the
 * orchestrator to emit `conversationId` on AgentEvent and useAgentStream to
 * retain it — deferred to the conversation-pinned pass. It is a
 * read-only mirror of the running task's timeline items — never sent to the phone
 * (the phone only ever receives the final message, via the bridge).
 *
 * Behaviour:
 *   • A slim "Step N" chip in the WhatsApp conversation head when the current
 *     turn produced at least one tool call.
 *   • Click toggles a popover listing every step in order with a one-line
 *     summary + output size (if any). Escape and click-outside both close it.
 *   • Capped at {@link MAX_STEPS} rows; older steps collapse to "+N earlier".
 *   • Runs entirely from in-memory timeline state — no backend calls, no new
 *     event. Empty or idle turns render nothing, so the surface stays quiet
 *     when the panel is hidden.
 */
export const MAX_STEPS = 50
export interface WaStepsRailItem {
  index: number
  kind: 'tool'
  name: string
  verb: string
  target: string
  pending: boolean
  isError?: boolean
  resultChars?: number
  images?: number
}
export interface WaStepsRailModel {
  items: WaStepsRailItem[]
  total: number
  omitted: number
}
const VERB_TABLE: Record<string, { verb: string; target?: (input: Record<string, unknown>) => string }> = {
  read_file: { verb: 'Read', target: (i) => String(i.path ?? i.file ?? '') },
  search_files: { verb: 'Search', target: (i) => String(i.pattern ?? i.regex ?? i.query ?? '') },
  grep_search: { verb: 'Search', target: (i) => String(i.query ?? i.pattern ?? '') },
  list_dir: { verb: 'List', target: (i) => String(i.path ?? '') },
  web_search: { verb: 'Web search', target: (i) => String(i.query ?? i.q ?? '') },
  whatsapp_get_media: { verb: 'Media', target: (i) => String(i.id ?? i.waId ?? '') },
  whatsapp_send_media: { verb: 'Send media', target: (_i) => '' },
  whatsapp_send_message: { verb: 'Send message', target: (_i) => '' },
  whatsapp_group_info: { verb: 'Group info', target: (i) => String(i.chat_jid ?? i.jid ?? '') },
  mcp__whatsapp__list_messages: { verb: 'List messages', target: (i) => String(i.chat_jid ?? i.jid ?? '') },
  mcp__whatsapp__get_message_context: { verb: 'Context', target: (i) => String(i.message_id ?? '') },
  mcp__whatsapp__search_contacts: { verb: 'Search contacts', target: (i) => String(i.query ?? '') },
  search_contacts: { verb: 'Search contacts', target: (i) => String(i.query ?? '') },
  write_file: { verb: 'Write', target: (i) => String(i.path ?? i.file ?? '') },
  edit_file: { verb: 'Edit', target: (i) => String(i.path ?? i.file ?? '') },
  apply_patch: { verb: 'Patch', target: (i) => String(i.path ?? '') },
  run_command: { verb: 'Run', target: (i) => String(i.command ?? i.cmd ?? '') }
}
function describe(name: string, input: Record<string, unknown>): { verb: string; target: string } {
  const entry = VERB_TABLE[name]
  if (entry) {
    return { verb: entry.verb, target: entry.target ? entry.target(input).trim() : '' }
  }
  if (name.startsWith('mcp__')) return { verb: 'MCP', target: name.slice(5).replace(/_/g, ' ') }
  if (name.startsWith('browser_')) return { verb: 'Browser', target: name.slice(8).replace(/_/g, ' ') }
  return { verb: 'Tool', target: name.replace(/_/g, ' ') }
}
/** Best-effort phase label for the chip while a turn is live: the first
 *  in-progress todo, else the count of completed todos. Falls back to undefined
 *  for turns with no todos hooked up — avoids inventing a phase no one wrote. */
function derivePhase(task: TimelineTask | undefined): string | undefined {
  if (!task?.todos || task.todos.length === 0) return undefined
  const current = task.todos.find((t) => t.status === 'in_progress')
  if (current?.text) return current.text
  const completed = task.todos.filter((t) => t.status === 'completed').length
  return completed > 0 ? `${completed}/${task.todos.length} todos` : undefined
}

type Tool = Extract<TimelineItem, { kind: 'tool' }>
/** Reduce the latest task's timeline items to the ordered steps rail model. */
export function buildStepsModel(task: TimelineTask | undefined, limit = MAX_STEPS): WaStepsRailModel {
  if (!task) return { items: [], total: 0, omitted: 0 }
  const tools = task.items.filter((it): it is Tool => it.kind === 'tool')
  const items: WaStepsRailItem[] = tools.map((t, index) => {
    const { verb, target } = describe(t.name, (t.input ?? {}) as Record<string, unknown>)
    return {
      index: index + 1,
      kind: 'tool',
      name: t.name,
      verb,
      target,
      pending: t.result === undefined,
      ...(t.isError !== undefined ? { isError: t.isError } : {}),
      ...(typeof t.result === 'string' ? { resultChars: t.result.length } : {}),
      ...(Array.isArray(t.images) ? { images: t.images.length } : {})
    }
  })
  const omitted = Math.max(0, items.length - limit)
  return { items: items.slice(-limit), total: items.length, omitted }
}
/** The chip + popover to embed in the WhatsApp conversation header. */
export function WaStepsRail({ task }: { task: TimelineTask | undefined }) {
  const model = useMemo(() => buildStepsModel(task), [task])
  const [open, setOpen] = useState(false)
  const popoverRef = useRef<HTMLDivElement>(null)
  const chipRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node | null
      if (!t) return
      if (popoverRef.current?.contains(t) || chipRef.current?.contains(t)) return
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer, true)
    }
  }, [open])
  // A turn that issued no tool calls stays silent — no permanent UI clutter.
  if (model.total === 0) return null
  const inFlight = task?.status === 'running' || model.items.some((i) => i.pending)
  const phase = derivePhase(task)
  return (
    <div className="cdx-wa-steps">
      <button
        type="button"
        ref={chipRef}
        className={`cdx-wa-steps__chip ${inFlight ? 'is-live' : ''}`}
        aria-label={`Show the ${model.total} internal steps this turn`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ListTree size={12} aria-hidden="true" />
        <span className="cdx-wa-steps__col">
          <span className="cdx-wa-steps__count">
            {inFlight ? `step ${model.total}` : model.total} <span className="cdx-wa-steps__unit">steps</span>
          </span>
          {phase ? <span className="cdx-wa-steps__phase" title={phase}>{phase}</span> : null}
        </span>
      </button>
      {open && (
        <div ref={popoverRef} className="cdx-wa-steps__popover" role="dialog" aria-label="Internal steps for this turn">
          <div className="cdx-wa-steps__head">
            <span className="cdx-wa-steps__title">Steps · {model.total}</span>
            <button type="button" className="cdx-wa-steps__close" onClick={() => setOpen(false)} aria-label="Close">
              <X size={12} />
            </button>
          </div>
          {model.omitted > 0 && <div className="cdx-wa-steps__omitted">+{model.omitted} earlier step{model.omitted === 1 ? '' : 's'}</div>}
          <ol className="cdx-wa-steps__list">
            {model.items.map((step) => (
              <li
                key={`${step.index}-${step.name}`}
                className={`cdx-wa-steps__row ${step.pending ? 'is-pending' : ''} ${step.isError ? 'is-error' : ''}`}
              >
                <span className="cdx-wa-steps__n">{step.index}</span>
                <span className="cdx-wa-steps__verb">{step.verb}</span>
                {step.target ? <span className="cdx-wa-steps__target" title={step.target}>{step.target}</span> : null}
                {step.resultChars !== undefined && (
                  <span className="cdx-wa-steps__size">{step.resultChars} ch</span>
                )}
                {step.images ? <span className="cdx-wa-steps__imgs">{step.images} img</span> : null}
                {step.isError ? <span className="cdx-wa-steps__err">err</span> : null}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  )
}
