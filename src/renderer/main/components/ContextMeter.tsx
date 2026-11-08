import type { WorkspaceId } from '@shared/types'
import { useContextWindow } from '../hooks/useContextWindow'
import { formatTokens } from '../lib/format'
import { CompactionReport } from './CompactionReport'
import './ContextMeter.css'

/** One label/value line in the hover breakdown. */
function Row({ label, value, dim, indent }: { label: string; value: string; dim?: boolean; indent?: boolean }) {
  const cls = `cdx-ctxmeter__row${dim ? ' cdx-ctxmeter__row--dim' : ''}${indent ? ' cdx-ctxmeter__row--indent' : ''}`
  return (
    <div className={cls}>
      <span className="cdx-ctxmeter__rowlabel">{label}</span>
      <span className="cdx-ctxmeter__rowvalue">{value}</span>
    </div>
  )
}

/**
 * Compact, self-contained context-window meter for a single workspace.
 *
 * The headline percentage is the last turn's REAL input — exactly what was sent
 * to the provider — as a share of the model's full context window. Under the
 * send-everything strategy every turn carries the entire conversation forward
 * (system prompt + memory + skills + tool schemas + the whole history + this
 * turn's tool results), so this number IS the whole-session footprint: it climbs
 * as the session grows and only steps back down when compaction runs (~90%),
 * folding the oldest turns into the durable summary.
 *
 * On hover: the whole-session cumulative input/output, the fixed overhead
 * breakdown, the live history vs the compaction trigger, and the last turn's
 * raw input/output/cached.
 */
export function ContextMeter({ workspace }: { workspace: WorkspaceId }) {
  const {
    contextWindow,
    contextKnown,
    contextEstimated,
    contextPct,
    usableWindow,
    compactionThreshold,
    compactionPct,
    historyTokens,
    historyTrigger,
    peakPct,
    peakInputTokens,
    sessionContextTokens,
    lastInputTokens,
    lastOutputTokens,
    lastReasoningTokens,
    lastCachedTokens,
    sessionInputTokens,
    sessionOutputTokens,
    sessionReasoningTokens,
    sessionCachedTokens,
    llmCalls,
    compactionCount,
    breakdown,
    supportsReasoning
  } = useContextWindow(workspace)

  const overhead = breakdown.systemPrompt + breakdown.memory + breakdown.skills + breakdown.tools
  // A meaningfully-higher peak than the current fill means the live conversation
  // was COMPACTED (older turns folded into the durable summary) — a real drop, not
  // a transient image leaving the window (the peak tracks the persistent history,
  // so a screenshot never moved it).
  const compacted = contextKnown && peakPct > contextPct + 5

  return (
    <>
      <div className="cdx-ctxmeter" tabIndex={0} aria-label="Context window breakdown">
        <div className="cdx-ctxmeter__head">
          <span className="cdx-ctxmeter__label">Context window</span>
          <span
            className="cdx-ctxmeter__value"
            title={
              contextKnown
                ? `${formatTokens(sessionContextTokens)} of the ${contextEstimated ? '~' : ''}${formatTokens(contextWindow)} context window — the persistent context re-sent every turn (system prompt + tools + memory + the whole conversation), which only steps down on a compaction` +
                  (compactionThreshold > 0 ? `. Compaction fires around ${compactionPct}% (${formatTokens(compactionThreshold)}).` : '') +
                  (contextEstimated ? ' · window estimated, not reported by the provider' : '')
                : undefined
            }
          >
            {contextKnown ? `${contextPct}% · ${contextEstimated ? '~' : ''}${formatTokens(contextWindow)}` : 'unknown'}
          </span>
        </div>
        <div className="cdx-ctxmeter__bar">
          <div className="cdx-ctxmeter__fill" style={{ width: `${contextKnown ? contextPct : 0}%` }} />
          {compacted && (
            <div
              className="cdx-ctxmeter__peak"
              style={{ left: `${peakPct}%` }}
              title={`Peaked at ${peakPct}% before compaction`}
            />
          )}
          {compactionPct > 0 && compactionPct < 100 && (
            <div
              className="cdx-ctxmeter__trigger"
              style={{ left: `${compactionPct}%` }}
              title={`Compaction fires around ${compactionPct}% (${formatTokens(compactionThreshold)}) — older turns fold into the durable summary here and the bar drops back to the carryover. The bar measures the full context window.`}
            />
          )}
        </div>
        {compacted && (
          <div
            className="cdx-ctxmeter__compacted"
            title="Older turns were summarized into the durable session memory — they are still available to the model, just compressed."
          >
            ↓ compacted from {peakPct}% · older turns summarized (kept in memory)
          </div>
        )}
        {!compacted && compactionPct > 0 && (
          <div
            className="cdx-ctxmeter__triggernote"
            title={`The whole session's context as a share of the ${formatTokens(contextWindow)} window. At ~${compactionPct}% (${formatTokens(compactionThreshold)}) the oldest turns fold into the durable summary and the bar steps back down.`}
          >
            compacts at ~{compactionPct}% · {formatTokens(contextWindow)} window
          </div>
        )}

        <div className="cdx-ctxmeter__tip" role="tooltip">
          {/* METER A — the LIVE context: what the next request will actually
              carry, against the usable capacity. This is the number that drives
              compaction, and the ONLY one that steps down when a cycle runs. */}
          <div
            className="cdx-ctxmeter__tiptitle"
            title="What the NEXT request will carry: system prompt + tools + memory + the retained conversation. Drops only when a compaction folds history away."
          >
            Current context
          </div>
          <Row
            label="Live context"
            value={usableWindow > 0 ? `${formatTokens(sessionContextTokens)} / ${formatTokens(usableWindow)}` : formatTokens(sessionContextTokens)}
          />
          {compactionThreshold > 0 && (
            <Row label={`Compacts at (${compactionPct}%)`} value={formatTokens(compactionThreshold)} dim />
          )}
          {usableWindow > 0 && (
            <Row
              label={usableWindow < contextWindow ? 'Usable capacity' : 'Model window'}
              value={formatTokens(usableWindow)}
              dim
            />
          )}
          {historyTrigger > 0 && (
            <div title="The retained conversation (local estimate) vs the history-side trigger. Compaction fires when it reaches this, folding the oldest turns into the durable summary.">
              <Row label="of which history" value={`${formatTokens(historyTokens)} / ${formatTokens(historyTrigger)}`} dim />
            </div>
          )}
          {contextKnown && peakInputTokens > 0 && (
            <Row label="Peak fill" value={`${peakPct}% · ${formatTokens(peakInputTokens)}`} dim />
          )}

          {/* METER B — CUMULATIVE session spend. Never decreases; a compaction
              shrinks meter A while these keep climbing. */}
          <div
            className="cdx-ctxmeter__tiptitle"
            title="Lifetime spend for this session: the sum over every provider call, including the compaction summaries. Never decreases."
          >
            Session total {compactionCount > 0 ? `· ${compactionCount} compaction${compactionCount === 1 ? '' : 's'}` : ''}
          </div>
          <Row label="Input" value={formatTokens(sessionInputTokens)} />
          {sessionCachedTokens > 0 && <Row label="of which cached" value={formatTokens(sessionCachedTokens)} dim indent />}
          <Row label="Output" value={formatTokens(sessionOutputTokens)} />
          {supportsReasoning && sessionReasoningTokens > 0 && (
            <Row label="of which thinking" value={formatTokens(sessionReasoningTokens)} dim indent />
          )}
          <Row label="Total" value={formatTokens(sessionInputTokens + sessionOutputTokens)} />
          {llmCalls > 0 && <Row label="LLM calls" value={String(llmCalls)} dim />}

          <div className="cdx-ctxmeter__tiptitle">Per-turn overhead · ~{formatTokens(overhead)}</div>
          <Row label="System prompt" value={formatTokens(breakdown.systemPrompt)} />
          <Row label="Memory" value={formatTokens(breakdown.memory)} />
          <Row label="Skills" value={formatTokens(breakdown.skills)} />
          <Row label="Tools" value={formatTokens(breakdown.tools)} />
          {breakdown.mcp > 0 && <Row label="of which MCP" value={formatTokens(breakdown.mcp)} dim indent />}
          {/* WHICH sources carry the weight — the offender is one select away
              from the aggregate figure. Non-core groups and MCP servers are
              listed; `core` (always offered) is omitted because it is the floor
              everyone pays. */}
          {breakdown.toolSources &&
            Object.entries(breakdown.toolSources)
              .filter(([src, toks]) => src !== 'core' && toks > 0)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 6)
              .map(([src, toks]) => <Row key={src} label={`  • ${src}`} value={formatTokens(toks)} dim indent />)}
          {breakdown.activeGroups && breakdown.activeGroups.length > 0 && (
            <div
              className="cdx-ctxmeter__row cdx-ctxmeter__row--dim"
              title="The lazy groups / MCP selectors the model may call THIS conversation, with an idle-expiry clock. MCP selectors drop after one run without a matching call."
            >
              <span className="cdx-ctxmeter__rowlabel">Active groups</span>
              <span className="cdx-ctxmeter__rowvalue">{breakdown.activeGroups.join(', ')}</span>
            </div>
          )}
          {overhead === 0 && <Row label="(runs after the next message)" value="" dim />}

          <div className="cdx-ctxmeter__tiptitle">Last turn</div>
          <Row label="Input" value={formatTokens(lastInputTokens)} />
          {lastCachedTokens > 0 && <Row label="cached" value={formatTokens(lastCachedTokens)} dim indent />}
          <Row label="Output" value={formatTokens(lastOutputTokens)} />
          {supportsReasoning && lastReasoningTokens > 0 && (
            <Row label="thinking" value={formatTokens(lastReasoningTokens)} dim indent />
          )}
        </div>
      </div>
      <CompactionReport workspace={workspace} />
    </>
  )
}
