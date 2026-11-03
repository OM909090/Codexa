import type { AgentEvent, ChatMediaItem, SubAgentStatus, TodoItem, WorkspaceId } from '@shared/types'
import type { SessionMessage } from '@shared/ipc'
import type { SwarmTraceEntry } from '@shared/swarm'

/**
 * The chat timeline's data model, plus the pure rebuild that reconstructs it
 * from a session's persisted transcript.
 *
 * Lives in `lib/` (not in the hook) deliberately: `useAgentStream` reaches the
 * preload bridge at module scope, so anything defined alongside it cannot be
 * imported by a plain unit test. The restore mapping — which persisted field
 * becomes which timeline item — is exactly the logic that silently loses data
 * when it drifts (assistant `reasoning` was persisted and replayed into the model
 * for a long time while this rebuild simply never read it, so every thought
 * bubble vanished on restart), so it belongs somewhere it can be tested directly.
 */

/** A diff produced by a tool call. */
export interface TimelineDiff {
  path: string
  added: number
  removed: number
  /**
   * The pre-edit content, when the tool could carry it. It is what the diff
   * view compares against — without it the owner would see a whole-file
   * addition instead of the changed region.
   */
  before?: string
  /**
   * The content right after THIS edit. A later edit must not rewrite what this
   * one changed, so the diff shows this pair — not the file as it is now.
   */
  after?: string
  /** The line the edit started on — the editor jumps here. */
  line?: number
}

export type TimelineItem =
  | { id: string; kind: 'text'; text: string }
  | { id: string; kind: 'thinking'; text: string }
  | {
      id: string
      kind: 'tool'
      toolId: string
      name: string
      input: Record<string, unknown>
      result?: string
      isError?: boolean
      images?: string[]
      diffs: TimelineDiff[]
      /**
       * Pre-computed "verb + target" label. Only a SUBAGENT trace sets this (its
       * lines are already human-formatted and carry no structured input); the
       * main timeline leaves it undefined and ToolRow derives the label from the
       * tool name + input as before.
       */
      label?: { verb: string; target: string }
    }
  | {
      id: string
      kind: 'subagent'
      subAgentId: string
      role: string
      title: string
      status: SubAgentStatus
      detail?: string
      error?: string
      toolName?: string
    }
  | { id: string; kind: 'notice'; text: string; level?: 'info' | 'warn' }
  /**
   * A past session the owner MIGRATED into this conversation: the handover the
   * model wrote for it (or the deterministic digest, when the model could not
   * write one), shown as a labelled block in the transcript.
   *
   * Live: from the `migrated_session` agent event. Restore: from the
   * persisted turn, which carries the `migrated-session` source.
   */
  | {
      id: string
      kind: 'migration'
      /** A human name for the migrated session. */
      title: string
      /** The handover itself. */
      text: string
      /** Who wrote it: the model, or the deterministic fallback digest. */
      source: 'model' | 'digest'
    }
  /**
   * Media the agent POSTED into the conversation (the `post_media` tool) —
   * rendered inline in the transcript as a media bubble.
   *
   * Live: from the `media` agent event. Restore: from the persisted tool
   * result, which carries the media items (the paths) — so a reopened session
   * still shows the picture the agent put in front of the owner.
   */
  | { id: string; kind: 'media'; media: ChatMediaItem[] }
  /**
   * A context-compaction CHECKPOINT: the inline marker in the transcript at the
   * point older turns were folded into the durable summary, carrying the summary
   * itself for an expandable dropdown.
   *
   * Live-only. One compaction cycle emits `compaction_report` TWICE — first with
   * the instant deterministic digest (`pending: true`), then again when the LLM
   * summary lands — and both share `at`, which is what lets the reducer upgrade
   * this row IN PLACE rather than appending a second checkpoint. Nothing
   * per-cycle is persisted, so a RESTORED transcript falls back to the plain
   * `notice` row the seam also emits (see `COMPACTION_NOTICE_PREFIX`).
   */
  | {
      id: string
      kind: 'compaction'
      /** Compaction cycle timestamp — the in-place upgrade key. */
      at: number
      compactedMessages: number
      /** Live-window tokens AFTER the fold (the ~10% carryover). */
      tokensAfter: number
      contextWindow: number
      summary: string
      /** True once the model-written summary replaced the deterministic digest. */
      llm: boolean
      /** The LLM summary is still being written (the digest is shown meanwhile). */
      pending?: boolean
      /** Model that wrote the summary, when reported. */
      model?: string
      /** Why the LLM summary did not land, when it was attempted and failed. */
      skipReason?: string
      /** Usable capacity (the meter's denominator) this cycle was measured on. */
      usableContext?: number
      /** Calibrated whole context before / after the cycle (meter axis). */
      contextBefore?: number
      contextAfter?: number
    }

export interface TimelineTask {
  taskId: string
  workspace: WorkspaceId
  title: string
  status: 'running' | 'done' | 'error'
  items: TimelineItem[]
  usage: { inputTokens: number; outputTokens: number; costUsd: number }
  toolCount: number
  /** The agent's live task checklist (from write_todos), if any. */
  todos?: TodoItem[]
  /** Why the task stopped (from the `done` event). Rendered so an abnormal stop
   *  — max steps, provider/tool error, cancellation, or one of the extended
   *  reasons (context_exhausted/rate_limited/tool_failure/model_error/crashed)
   *  — is never silent (S6). Derived from the shared `done` reason union so it
   *  stays in lockstep with the contract; unknown labels fall through to a
   *  generic "Stopped" in MessageList (no new render logic here — that's 2.4). */
  doneReason?: Extract<AgentEvent, { type: 'done' }>['reason']
  /** Origin of the turn — 'voice-island' when this task was spoken through the
   *  hands-free island (from the persisted user message's `source`). Lets the
   *  transcript badge the stretch of a conversation that was done by voice. */
  source?: string
  /** The opening user message's exact text, rendered as a real user-message
   *  block (not just the derived task title). Live: from the `user_message`
   *  event; restore: the persisted user turn's content. */
  userText?: string
  /** Uploaded image data-URLs on the opening user message, shown inside that
   *  user-message block. Live: from the `user_message` event; restore: the
   *  persisted (rehydrated) `images`. */
  userImages?: string[]
}

/**
 * Split a persisted migration note into its title + handover body.
 *
 * The note's own framing (the header line and the closing instruction to the
 * model) is addressed to the MODEL — the transcript shows the handover itself,
 * under its own heading.
 */
export function parseMigrationNote(content: string): { title: string; text: string } {
  const lines = content.split('\n')
  const title = /\*\*Migrated from the earlier session "(.+?)"\*\*/.exec(lines[0] ?? '')?.[1] ?? 'an earlier session'
  const end = lines.findIndex((l) => l.startsWith('Treat the above as background'))
  const body = lines.slice(1, end === -1 ? lines.length : end).join('\n').trim()
  return { title, text: body }
}

/**
 * Rebuild the chat timeline from a session's persisted transcript.
 *
 * Mapping:
 *   • a `user` turn with text            → starts a new task (its title)
 *   • a `user` turn with only toolResults → pairs results back onto tool rows
 *   • an `assistant` turn's `reasoning`  → a `thinking` item (before the text,
 *     which is the order it was produced in)
 *   • an `assistant` turn's `content`    → a `text` item
 *   • an `assistant` turn's `toolUses`   → `tool` items
 *
 * Pure: `nextId` is injected so ids are deterministic under test.
 */
export function buildRestored(
  messages: SessionMessage[],
  workspace: WorkspaceId,
  nextId: () => string
): TimelineTask[] {
  const tasks: TimelineTask[] = []
  let cur: TimelineTask | null = null
  const fresh = (title: string): TimelineTask => ({
    taskId: nextId(),
    workspace,
    title,
    status: 'done',
    items: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    toolCount: 0
  })
  for (const m of messages) {
    const toolResults = m.toolResults ?? []
    const toolUses = m.toolUses ?? []

    if (m.role === 'user') {
      // A MIGRATED session's handover: not a request from the owner, but a
      // labelled block that joins the conversation. It is appended to the task
      // it was migrated into, so it does not split the transcript into a "turn"
      // the owner never started (which is what it looked like before).
      if (m.source?.startsWith('migrated-session')) {
        const { title, text } = parseMigrationNote(m.content)
        const item: TimelineItem = {
          id: nextId(),
          kind: 'migration',
          title,
          text,
          source: m.source === 'migrated-session-digest' ? 'digest' : 'model'
        }
        if (cur) {
          cur.items = [...cur.items, item]
        } else {
          cur = fresh(`Migrated session: ${title}`)
          cur.items = [item]
          tasks.push(cur)
        }
        continue
      }
      // A tool-result turn (no text, just results) pairs back onto the current
      // task's tool rows — it must not spawn a blank task.
      if (toolResults.length > 0 && !m.content.trim()) {
        if (cur) {
          for (const r of toolResults) {
            cur.items = cur.items.map((it) =>
              it.kind === 'tool' && it.toolId === r.toolUseId
                ? {
                    ...it,
                    result: r.content,
                    ...(r.isError !== undefined ? { isError: r.isError } : {}),
                    // The line changes ride on the persisted tool result, so the
                    // card still shows its +N / -M after a restart — and the
                    // "before" content lets the diff view show the real change.
                    ...(r.diffs && r.diffs.length > 0
                      ? {
                          diffs: [
                            ...it.diffs,
                            ...r.diffs.map((d) => ({
                              path: d.path,
                              added: d.added,
                              removed: d.removed,
                              ...(d.before !== undefined ? { before: d.before } : {}),
                              ...(d.after !== undefined ? { after: d.after } : {}),
                              ...(d.line !== undefined ? { line: d.line } : {})
                            }))
                          ]
                        }
                      : {})
                  }
                : it
            )
            // Media the agent POSTED in that step — the bubble is rebuilt from
            // the persisted tool result, so the picture survives the restart.
            // Consecutive posts merge into ONE deck, exactly as the live stream
            // groups them.
            if (r.media && r.media.length > 0) {
              const last = cur.items[cur.items.length - 1]
              cur.items =
                last && last.kind === 'media'
                  ? [...cur.items.slice(0, -1), { ...last, media: [...last.media, ...r.media] }]
                  : [...cur.items, { id: nextId(), kind: 'media', media: r.media }]
            }
          }
        }
        continue
      }
      cur = fresh(m.content)
      if (m.source) cur.source = m.source
      cur.userText = m.content
      if (m.images && m.images.length > 0) cur.userImages = m.images
      tasks.push(cur)
    } else if (m.role === 'assistant') {
      if (!cur) {
        cur = fresh('')
        tasks.push(cur)
      }
      // The agent RUN this turn belongs to. The restored task used to keep the
      // synthetic id (`r1`, `r2`, …), so the per-generation file REVERT — which
      // is keyed by the generation id (=== the agent's task id) — never matched
      // a restored row: the Revert control was gone after a restart, and a
      // revert call would have targeted a bogus generation.
      if (m.taskId) cur.taskId = m.taskId
      // Restore the model's THINKING.
      //
      // Reasoning has always been persisted on the assistant turn
      // (SessionService → `messages.meta.reasoning`) and replayed into the
      // model's context on restore — but this rebuild never read it, so after a
      // restart every thought bubble vanished from the timeline while the text
      // and tool rows came back. The reasoning that explains WHY the agent did
      // what it did was on disk the whole time and simply not rendered.
      //
      // Emitted BEFORE the reply text, which is the order it was produced in
      // (the model thinks, then answers), matching the live `thought` stream.
      if (m.reasoning && m.reasoning.trim()) {
        cur.items = [...cur.items, { id: nextId(), kind: 'thinking', text: m.reasoning }]
      }
      if (m.content.trim()) {
        cur.items = [...cur.items, { id: nextId(), kind: 'text', text: m.content }]
      }
      for (const tu of toolUses) {
        cur.toolCount += 1
        cur.items = [
          ...cur.items,
          { id: nextId(), kind: 'tool', toolId: tu.id, name: tu.name, input: tu.input ?? {}, diffs: [] }
        ]
      }
    }
  }
  return tasks
}


/**
 * The ordinal of each task among the REAL user prompts of the session.
 *
 * The conversation revert passes this ordinal to the backend, which counts
 * prompts across the WHOLE persisted transcript — while the timeline keeps
 * only the recent turns. `offset` is the number of prompts the trimmed
 * timeline has dropped, so the two indexes agree; without it the ordinals
 * drift and reverting the oldest visible prompt truncates the session from
 * its FIRST prompt.
 *
 * Pure (no React) so it can be pinned directly.
 */
export function userTurnIndices(tasks: TimelineTask[], offset = 0): number[] {
  let seq = offset - 1
  return tasks.map((t) => {
    const hasUser = t.userText !== undefined || (t.userImages?.length ?? 0) > 0
    return hasUser ? ++seq : -1
  })
}

/**
 * Fold a SUBAGENT's transcript (`SwarmTraceEntry[]`) into the same
 * {@link TimelineItem} model the main chat renders.
 *
 * WHY: the drill-in used to render trace lines with a bespoke row that showed
 * none of what the main chat shows — no collapsible thinking, no expandable tool
 * calls with results, no Markdown (so tables/code/diagrams arrived as raw text).
 * Converting to `TimelineItem[]` lets the drill-in reuse the EXACT renderers, so
 * a subagent session looks and behaves like the main one.
 *
 * Mapping:
 *   • 'thought'            → thinking (collapsible in the UI)
 *   • 'text'              → text (rendered as Markdown)
 *   • 'tool'              → a tool item; the NEXT 'result' is paired onto it
 *   • 'result' (unpaired) → a text item (a result with no preceding tool call)
 *   • 'notice'/'awareness'→ notice
 *
 * The swarm trace has no `toolUseId`, so a result is paired positionally onto the
 * most recent tool item still awaiting one — which is correct because the runner
 * emits a tool line immediately followed by its result line, in order.
 *
 * The tool label is split from the trace text, which the runtime already formats
 * as "verb noun: target" (e.g. "read file: src/auth/login.ts"). That split is
 * returned on the item as `label` so the shared ToolRow can render the real
 * target without re-deriving it from structured input the trace does not carry.
 */
export function foldSubAgentTrace(trace: SwarmTraceEntry[], nextId: () => string): TimelineItem[] {
  const items: TimelineItem[] = []
  // The most recent tool item still missing its result (positional pairing).
  let openTool: Extract<TimelineItem, { kind: 'tool' }> | null = null
  // The thinking block currently being accumulated. The runner flushes reasoning
  // in 240-char chunks as SEPARATE `thought` entries, so without this every chunk
  // rendered as its own "Thought for a moment" row, with sentences split across
  // rows. Consecutive thoughts are re-joined into ONE block (broken only by a
  // non-thought entry — real output that came after the model stopped thinking).
  let openThought: Extract<TimelineItem, { kind: 'thinking' }> | null = null

  for (const entry of trace) {
    if (entry.kind !== 'thought') openThought = null
    switch (entry.kind) {
      case 'thought':
        if (entry.text.trim() || openThought) {
          if (openThought) {
            // Chunks are stored untrimmed by the runner, so a raw concatenation
            // reconstructs the original stream exactly.
            openThought.text += entry.text
          } else {
            openThought = { id: entry.id, kind: 'thinking', text: entry.text }
            items.push(openThought)
          }
        }
        openTool = null
        break
      case 'text':
        if (entry.text.trim()) items.push({ id: entry.id, kind: 'text', text: entry.text })
        openTool = null
        break
      case 'tool': {
        const { verb, target } = splitToolLabel(entry.text, entry.tool)
        const item: Extract<TimelineItem, { kind: 'tool' }> = {
          id: entry.id,
          kind: 'tool',
          toolId: entry.id,
          name: entry.tool ?? 'tool',
          input: {},
          diffs: [],
          label: { verb, target }
        }
        items.push(item)
        openTool = item
        break
      }
      case 'result':
        // Pair onto the tool call it belongs to; if somehow orphaned, surface it
        // as text so a real result is never silently dropped.
        if (openTool) {
          openTool.result = entry.text
          if (entry.isError) openTool.isError = true
          openTool = null
        } else if (entry.text.trim()) {
          items.push({ id: entry.id, kind: 'text', text: entry.text })
        }
        break
      case 'notice':
      case 'awareness':
        if (entry.text.trim()) items.push({ id: entry.id, kind: 'notice', text: entry.text, level: 'info' })
        openTool = null
        break
      default:
        // Unknown kind: keep it visible as text rather than dropping it.
        if (entry.text.trim()) items.push({ id: entry.id, kind: 'text', text: entry.text })
        openTool = null
    }
  }
  // Trim the merged thinking blocks for display (chunks were kept untrimmed so
  // the concatenation above is exact; the whole block is trimmed once here).
  for (const it of items) if (it.kind === 'thinking') it.text = it.text.trim()
  void nextId // ids come from the stable trace entry ids; kept for signature parity
  return items
}

/**
 * Split a runtime-formatted trace line ("verb noun: target") into the verb/target
 * the shared ToolRow shows. Falls back to a humanized tool name when the text has
 * no "target" half, so an unknown tool still reads cleanly.
 */
export function splitToolLabel(text: string, tool?: string): { verb: string; target: string } {
  const idx = text.indexOf(':')
  if (idx > 0) {
    const verb = text.slice(0, idx).trim()
    const target = text.slice(idx + 1).trim()
    if (verb) return { verb: capitalize(verb), target }
  }
  // No colon: the whole line is the verb, unless we can humanize the tool name.
  if (text.trim()) return { verb: capitalize(text.trim()), target: '' }
  const name = (tool ?? 'tool').replace(/_/g, ' ')
  return { verb: capitalize(name), target: '' }
}

function capitalize(s: string): string {
  return s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s
}
