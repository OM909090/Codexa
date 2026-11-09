import { useEffect, useRef, useState } from 'react'
import type { WhatsAppContextUsage, WhatsAppTurnProbe } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { swallow } from '@shared/swallow'
import { formatTokens } from '../lib/format'
import './WaContextPanel.css'

export interface WaContextPanelProps {
  jid: string
  /** Per-JID usage row from `whatsappContextUsage` (may be missing before first turn). */
  usage?: WhatsAppContextUsage
  /** Active model context window (shared); used when the ledger has no usableContext. */
  contextWindow: number
  contextKnown: boolean
}

/**
 * Deep transparency for ONE WhatsApp conversation: context fill + last-turn probe.
 *
 * Privacy: probe carries counts/outcomes only — no message bodies, tool args, or
 * result text (see `WhatsAppTurnProbe` / turnProbe.ts).
 */
export function WaContextPanel({ jid, usage, contextWindow, contextKnown }: WaContextPanelProps) {
  const [probe, setProbe] = useState<WhatsAppTurnProbe | null>(null)
  const [open, setOpen] = useState(false)
  const chipRef = useRef<HTMLButtonElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!hasBridge || !jid) {
      setProbe(null)
      return
    }
    if (typeof codexa.getWhatsAppProbe !== 'function') return
    let alive = true
    const pull = (): void => {
      try {
        void codexa
          .getWhatsAppProbe(jid)
          .then((p) => {
            if (alive) setProbe(p)
          })
          .catch((err) => swallow(err, 'ui.wa_probe_failed', { jid }, 'warn'))
      } catch (err) {
        swallow(err, 'ui.wa_probe_failed', { jid }, 'warn')
      }
    }
    pull()
    const offMsg = codexa.onWhatsAppMessage((m) => {
      if (m.jid === jid) pull()
    })
    return () => {
      alive = false
      offMsg()
    }
  }, [jid])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    const onPointer = (e: PointerEvent): void => {
      const t = e.target as Node | null
      if (!t) return
      if (bodyRef.current?.contains(t) || chipRef.current?.contains(t)) return
      setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer, true)
    }
  }, [open])

  const ledger = usage && typeof usage.contextTokens === 'number' && (usage.usableContext ?? 0) > 0
  const tokens = ledger ? (usage.contextTokens ?? 0) : (usage?.inputTokens ?? 0)
  const denom = ledger ? (usage.usableContext ?? 0) : contextKnown ? contextWindow : 0
  const pct = denom > 0 && tokens > 0 ? Math.min(100, Math.round((tokens / denom) * 100)) : null
  const approx = ledger && usage?.calibrated === false ? '~' : ''

  const ctx = probe?.context
  const overhead = ctx
    ? ctx.systemPrompt + ctx.memory + ctx.skills + ctx.tools + ctx.mcp
    : 0
  const hasProbeTurn = Boolean(probe?.taskId || probe?.turn || (probe?.tools?.length ?? 0) > 0)

  return (
    <div className="cdx-wa-ctxpanel">
      <button
        type="button"
        ref={chipRef}
        className="cdx-wa-ctxpanel__chip"
        aria-expanded={open}
        aria-controls={`wa-ctx-${jid}`}
        onClick={() => setOpen((v) => !v)}
        title="Context fill and last-turn probe for this chat"
      >
        <span className="cdx-wa-ctxpanel__label">Context</span>
        {pct != null ? (
          <>
            <span className="cdx-wa-ctxpanel__track" aria-hidden="true">
              <span
                className={`cdx-wa-ctxpanel__fill${pct >= 85 ? ' cdx-wa-ctxpanel__fill--hot' : ''}`}
                style={{ width: `${pct}%` }}
              />
            </span>
            <span className="cdx-wa-ctxpanel__pct">
              {approx}{pct}%
            </span>
          </>
        ) : (
          <span className="cdx-wa-ctxpanel__pct cdx-wa-ctxpanel__pct--empty">—</span>
        )}
      </button>
      {open ? (
        <div
          ref={bodyRef}
          id={`wa-ctx-${jid}`}
          className="cdx-wa-ctxpanel__body"
          role="region"
          aria-label="WhatsApp context breakdown"
        >
          <section className="cdx-wa-ctxpanel__sec">
            <header className="cdx-wa-ctxpanel__sec-head">Fill</header>
            {pct != null && denom > 0 ? (
              <ul className="cdx-wa-ctxpanel__rows">
                <li>
                  <span>Persistent context</span>
                  <span>
                    {approx}{formatTokens(tokens)} / {formatTokens(denom)}
                  </span>
                </li>
                <li>
                  <span>Source</span>
                  <span>{ledger ? (usage?.calibrated ? 'ledger (calibrated)' : 'ledger (estimate)') : 'last input'}</span>
                </li>
              </ul>
            ) : (
              <p className="cdx-wa-ctxpanel__empty">No turn measured for this chat yet.</p>
            )}
          </section>

          <section className="cdx-wa-ctxpanel__sec">
            <header className="cdx-wa-ctxpanel__sec-head">Last turn probe</header>
            {!hasProbeTurn ? (
              <p className="cdx-wa-ctxpanel__empty">No probe yet — runs after the next agent turn.</p>
            ) : (
              <>
                {probe?.turn ? (
                  <ul className="cdx-wa-ctxpanel__rows">
                    <li>
                      <span>Kind</span>
                      <span>
                        {probe.turn.kind}
                        {probe.turn.origin ? ` · ${probe.turn.origin}` : ''}
                      </span>
                    </li>
                    <li>
                      <span>Terminal</span>
                      <span>
                        {probe.turn.skipped
                          ? `skipped (${probe.turn.skipped})`
                          : `${probe.turn.terminal ?? '—'}${probe.turn.delivered === true ? ' · delivered' : probe.turn.delivered === false ? ' · not delivered' : ''}`}
                      </span>
                    </li>
                    {typeof probe.turn.durationMs === 'number' ? (
                      <li>
                        <span>Duration</span>
                        <span>{probe.turn.durationMs} ms</span>
                      </li>
                    ) : null}
                  </ul>
                ) : null}

                {ctx ? (
                  <ul className="cdx-wa-ctxpanel__rows">
                    <li>
                      <span>System</span>
                      <span>{formatTokens(ctx.systemPrompt)}</span>
                    </li>
                    <li>
                      <span>Memory</span>
                      <span>{formatTokens(ctx.memory)}</span>
                    </li>
                    <li>
                      <span>Skills</span>
                      <span>{formatTokens(ctx.skills)}</span>
                    </li>
                    <li>
                      <span>Tools</span>
                      <span>{formatTokens(ctx.tools)}</span>
                    </li>
                    <li>
                      <span>MCP</span>
                      <span>{formatTokens(ctx.mcp)}</span>
                    </li>
                    <li>
                      <span>Overhead</span>
                      <span>{formatTokens(overhead)}</span>
                    </li>
                    {ctx.omittedBlocks && ctx.omittedBlocks.length > 0 ? (
                      <li>
                        <span>Omitted</span>
                        <span>{ctx.omittedBlocks.join(', ')}</span>
                      </li>
                    ) : null}
                  </ul>
                ) : null}

                {probe?.provider ? (
                  <ul className="cdx-wa-ctxpanel__rows">
                    <li>
                      <span>Provider in</span>
                      <span>{formatTokens(probe.provider.lastInputTokens ?? 0)}</span>
                    </li>
                    <li>
                      <span>Provider out</span>
                      <span>{formatTokens(probe.provider.lastOutputTokens ?? 0)}</span>
                    </li>
                    {typeof probe.provider.cachedTokens === 'number' && probe.provider.cachedTokens > 0 ? (
                      <li>
                        <span>Cached</span>
                        <span>{formatTokens(probe.provider.cachedTokens)}</span>
                      </li>
                    ) : null}
                  </ul>
                ) : null}

                {probe?.tools && probe.tools.length > 0 ? (
                  <div className="cdx-wa-ctxpanel__tools">
                    <header className="cdx-wa-ctxpanel__sec-head">Tools ({probe.tools.length})</header>
                    <ul className="cdx-wa-ctxpanel__tool-list">
                      {probe.tools.map((t, i) => (
                        <li key={`${t.name}-${i}`}>
                          <span className="cdx-wa-ctxpanel__tool-name">{t.name}</span>
                          <span className="cdx-wa-ctxpanel__tool-meta">
                            {typeof t.ms === 'number' ? `${t.ms}ms` : '—'}
                            {t.isError ? ' · err' : ''}
                            {t.viaMcp ? ' · mcp' : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {probe?.policy ? (
                  <ul className="cdx-wa-ctxpanel__rows cdx-wa-ctxpanel__rows--policy">
                    <li>
                      <span>Autonomy</span>
                      <span>{probe.policy.autonomy}</span>
                    </li>
                    <li>
                      <span>Allowlisted</span>
                      <span>{probe.policy.allowlisted ? 'yes' : 'no'}</span>
                    </li>
                    <li>
                      <span>External surface</span>
                      <span>{probe.policy.externalSurface ? 'yes' : 'no'}</span>
                    </li>
                    <li>
                      <span>No human in loop</span>
                      <span>{probe.policy.noHumanInTheLoop ? 'yes' : 'no'}</span>
                    </li>
                  </ul>
                ) : null}
              </>
            )}
          </section>
        </div>
      ) : null}
    </div>
  )
}
