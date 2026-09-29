import { useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import { useCompactionReport } from '../hooks/useCompactionReport'
import { formatTokens } from '../lib/format'
import './CompactionReport.css'

/** Coarse relative time for a compaction timestamp. */
function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 5) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  return `${h}h ago`
}

/**
 * Per-workspace context-compaction dropdown.
 *
 * Collapsed by default (a slim header) so it drops into any workspace's usage
 * panel without taking space. When the live window crosses ~90% and is compacted
 * to the ~10% carryover, the Orchestrator emits a report: this shows WHEN it
 * happened, how many turns were folded out, how much context is now carried, and
 * the LLM-written SUMMARY that seeds the ongoing session (the row appears while it
 * is being written, then fills in when it lands). Rendered per workspace, so every
 * workspace has its own live compaction view.
 */
export function CompactionReport({ workspace }: { workspace: WorkspaceId }) {
  const { latest, history } = useCompactionReport(workspace)
  const [open, setOpen] = useState(false)

  const pct =
    latest && latest.contextWindow > 0 ? Math.round((latest.tokensAfter / latest.contextWindow) * 100) : null

  return (
    <div className={`cdx-compact${open ? ' cdx-compact--open' : ''}`}>
      <button
        type="button"
        className="cdx-compact__head"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <span className="cdx-compact__chev" aria-hidden>
          ▸
        </span>
        <span className="cdx-compact__title">Context compaction</span>
        {latest ? (
          <span
            className={`cdx-compact__badge${latest.pending ? ' cdx-compact__badge--pending' : latest.llm ? ' cdx-compact__badge--llm' : ''}`}
          >
            {latest.pending ? 'summarizing…' : latest.llm ? 'LLM' : 'no summary'}
          </span>
        ) : (
          <span className="cdx-compact__badge cdx-compact__badge--idle">none yet</span>
        )}
      </button>

      {open && (
        <div className="cdx-compact__body">
          {!latest && (
            <p className="cdx-compact__empty">
              No compaction has run in this session yet. When the context fills to 85% of the usable window, older
              turns are summarized into a ~10% carryover that seeds the ongoing session — the live
              report will appear here.
            </p>
          )}

          {latest && (
            <>
              <div className="cdx-compact__meta">
                <span>{ago(latest.at)}</span>
                <span aria-hidden>·</span>
                <span>{latest.compactedMessages} msg compacted</span>
                <span aria-hidden>·</span>
                <span>
                  {formatTokens(latest.tokensAfter)} carried{pct !== null ? ` (${pct}%)` : ''}
                </span>
              </div>
              <div className="cdx-compact__source">
                {latest.pending
                  ? 'Writing the LLM summary for this cycle…'
                  : latest.llm
                    ? `Summary written by the model${latest.model ? ` · ${latest.model}` : ''}.`
                    : 'No LLM summary for this cycle.'}
              </div>
              {/* WHY no summary landed. There is no heuristic substitute, so a
                  permanently-failing summary path is stated outright rather than
                  masked by mechanical prose. */}
              {!latest.pending && !latest.llm && latest.skipReason && (
                <div className="cdx-compact__skip" title="The LLM summary was attempted but did not land, so this cycle has no summary.">
                  LLM summary failed — {latest.skipReason}
                </div>
              )}
              <div className="cdx-compact__summary">{latest.summary || '(empty summary)'}</div>

              {history.length > 1 && (
                <details className="cdx-compact__history">
                  <summary>Earlier compactions ({history.length - 1})</summary>
                  {history.slice(1).map((r, i) => (
                    <div className="cdx-compact__histitem" key={`${r.at}-${i}`}>
                      <div className="cdx-compact__meta">
                        <span>{ago(r.at)}</span>
                        <span aria-hidden>·</span>
                        <span>{r.compactedMessages} msg</span>
                        <span aria-hidden>·</span>
                        <span>{r.llm ? 'LLM' : 'no summary'}</span>
                      </div>
                      <div className="cdx-compact__summary">{r.summary || '(empty summary)'}</div>
                    </div>
                  ))}
                </details>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
