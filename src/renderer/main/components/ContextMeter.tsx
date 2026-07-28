import type { WorkspaceId } from '@shared/types'
import { useContextWindow } from '../hooks/useContextWindow'
import { formatTokens } from '../lib/format'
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
 * Compact, self-contained context-window meter for a single workspace. Shows
 * how full the active model's context window is based on the latest turn's
 * input tokens, and — on hover/focus — a full BREAKDOWN of where the tokens go:
 * the whole session's cumulative input/output, the fixed per-turn overhead
 * (system prompt, injected memory, loaded skills, tool schemas + the MCP
 * subset), and the last turn's input/output/cached. Rendered per workspace, so
 * every workspace gets its own live breakdown.
 */
export function ContextMeter({ workspace }: { workspace: WorkspaceId }) {
  const {
    contextWindow,
    contextPct,
    lastInputTokens,
    lastOutputTokens,
    lastReasoningTokens,
    lastCachedTokens,
    sessionInputTokens,
    sessionOutputTokens,
    breakdown,
    supportsReasoning
  } = useContextWindow(workspace)

  const overhead = breakdown.systemPrompt + breakdown.memory + breakdown.skills + breakdown.tools

  return (
    <div className="cdx-ctxmeter" tabIndex={0} aria-label="Context window breakdown">
      <div className="cdx-ctxmeter__head">
        <span className="cdx-ctxmeter__label">Context window</span>
        <span className="cdx-ctxmeter__value">
          {contextPct}% · {formatTokens(contextWindow)}
        </span>
      </div>
      <div className="cdx-ctxmeter__bar">
        <div className="cdx-ctxmeter__fill" style={{ width: `${contextPct}%` }} />
      </div>

      <div className="cdx-ctxmeter__tip" role="tooltip">
        <div className="cdx-ctxmeter__tiptitle">Session total</div>
        <Row label="Input" value={formatTokens(sessionInputTokens)} />
        <Row label="Output" value={formatTokens(sessionOutputTokens)} />
        <Row label="Total" value={formatTokens(sessionInputTokens + sessionOutputTokens)} />

        <div className="cdx-ctxmeter__tiptitle">Per-turn overhead · ~{formatTokens(overhead)}</div>
        <Row label="System prompt" value={formatTokens(breakdown.systemPrompt)} />
        <Row label="Memory" value={formatTokens(breakdown.memory)} />
        <Row label="Skills" value={formatTokens(breakdown.skills)} />
        <Row label="Tools" value={formatTokens(breakdown.tools)} />
        {breakdown.mcp > 0 && <Row label="of which MCP" value={formatTokens(breakdown.mcp)} dim indent />}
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
  )
}
