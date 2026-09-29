import { useState } from 'react'
import { Layers, Loader2 } from 'lucide-react'
import type { TimelineItem } from '../hooks/useAgentStream'
import { formatTokens } from '../lib/format'
import { contextFillPct } from '@shared/contextFill'
import { SafeMarkdown } from './SafeMarkdown'
import './CompactionCheckpoint.css'

type CompactionItem = Extract<TimelineItem, { kind: 'compaction' }>

/**
 * The inline context-compaction CHECKPOINT.
 *
 * Marks the exact point in the transcript where the live window crossed the
 * compaction trigger (85% of usable) and the older turns were folded into the durable
 * session summary, and — unlike the bare one-line notice it replaces — carries
 * that summary in an expandable dropdown.
 *
 * WHY IT EXISTS: the summary used to live ONLY in the collapsed per-workspace
 * "Context compaction" panel next to the context meter. The transcript showed
 * nothing but "Context compacted: N older message(s)…", which is the DETERMINISTIC
 * half of the cycle — so a model-written summary that had in fact landed was
 * indistinguishable from one that never ran. Putting the summary at the seam, in
 * the conversation, makes the LLM step self-evident: the badge reads
 * `summarizing…` while the model writes it and flips to `LLM` in place when it
 * lands (both emits share `at`; see the reducer in `useAgentStream`).
 *
 * Collapsed by default so a long summary never displaces the conversation.
 */
export function CompactionCheckpoint({ item }: { item: CompactionItem }) {
  const [open, setOpen] = useState(false)

  // Where the context restarts after the fold, on the SAME axis as the gauge: the
  // whole calibrated context (overhead + summary + verbatim tail) over the usable
  // capacity. Older reports lack these and fall back to history ÷ raw window.
  const onMeterAxis = (item.usableContext ?? 0) > 0 && typeof item.contextAfter === 'number'
  const pct = onMeterAxis
    ? contextFillPct(item.contextAfter ?? 0, item.usableContext ?? 0)
    : item.contextWindow > 0
      ? Math.round((item.tokensAfter / item.contextWindow) * 100)
      : null
  const beforePct =
    onMeterAxis && typeof item.contextBefore === 'number' ? contextFillPct(item.contextBefore, item.usableContext ?? 0) : null
  const summary = item.summary.trim()

  return (
    <div className={`cdx-ckpt${open ? ' cdx-ckpt--open' : ''}`}>
      <div className="cdx-ckpt__marker">
        <span className="cdx-ckpt__rule" aria-hidden />
        <span className="cdx-ckpt__mark">
          {item.pending ? (
            <Loader2 size={12} className="cdx-ckpt__spin" aria-hidden />
          ) : (
            <Layers size={12} aria-hidden />
          )}
          <span className="cdx-ckpt__marktext">Conversation summarized</span>
          <span
            className={`cdx-ckpt__badge${
              item.pending ? ' cdx-ckpt__badge--pending' : item.llm ? ' cdx-ckpt__badge--llm' : ''
            }`}
            title={
              item.pending
                ? 'The model is writing the carryover summary; the instant heuristic digest is in use meanwhile.'
                : item.llm
                  ? `Summary written by the model${item.model ? ` (${item.model})` : ''}.`
                  : 'Deterministic (heuristic) summary — the model-written one did not land.'
            }
          >
            {item.pending ? 'summarizing…' : item.llm ? 'LLM' : 'heuristic'}
          </span>
        </span>
        <span className="cdx-ckpt__rule" aria-hidden />
      </div>

      <p className="cdx-ckpt__why">
        This conversation reached the model&apos;s context limit.{' '}
        <strong>{item.compactedMessages}</strong> earlier message
        {item.compactedMessages === 1 ? '' : 's'} were summarized, and the summary is sent to the
        model as context instead of the full text.
      </p>

      <div className="cdx-ckpt__meta">
        <span>{formatTokens(onMeterAxis ? (item.contextAfter ?? 0) : item.tokensAfter)} carried forward</span>
        {pct !== null && (
          <>
            <span aria-hidden>·</span>
            {onMeterAxis ? (
              <span
                title={`Context restarts at ${pct}% of the usable ${formatTokens(item.usableContext ?? 0)} (system prompt + tools + summary + the most recent turns)`}
              >
                {beforePct !== null ? `${beforePct}% → ${pct}%` : `${pct}%`} of usable
              </span>
            ) : (
              <span title={`of the ${formatTokens(item.contextWindow)} context window`}>
                {pct}% of {formatTokens(item.contextWindow)}
              </span>
            )}
          </>
        )}
        {!item.pending && item.llm && item.model && (
          <>
            <span aria-hidden>·</span>
            <span className="cdx-ckpt__model">{item.model}</span>
          </>
        )}
      </div>

      {/* WHY the model-written summary didn't replace the heuristic digest. Without
          this a permanently-failing summarizer is indistinguishable from the
          feature being switched off. */}
      {!item.pending && !item.llm && item.skipReason && (
        <div className="cdx-ckpt__skip">LLM summary skipped — {item.skipReason}</div>
      )}

      <button
        type="button"
        className="cdx-ckpt__toggle"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <span className="cdx-ckpt__chev" aria-hidden>
          ▸
        </span>
        <span>Conversation Summary</span>
      </button>

      {open && (
        <div className="cdx-ckpt__body">
          {summary ? (
            <SafeMarkdown className="cdx-ckpt__summary">{summary}</SafeMarkdown>
          ) : (
            <p className="cdx-ckpt__empty">
              {item.pending
                ? 'The summary is being written…'
                : 'No summary text was produced for this compaction.'}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
