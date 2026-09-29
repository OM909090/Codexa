import { useMemo, useState } from 'react'
import { RotateCcw, ChevronDown, ChevronUp } from 'lucide-react'
import { useKnowledgeHealth } from '../hooks/useKnowledgeHealth'
import { describeKnowledgeHealth, type HealthLine } from '../lib/knowledgeHealth'
import { pushToast } from './Toast'
import './KnowledgeHealthStrip.css'

/**
 * The RAG stack's health, in one line above the knowledge graph.
 *
 * Before this, a failing embedder / Qdrant / LightRAG was invisible: recall just
 * quietly got worse. Each pill now says what the component is doing, when it
 * will retry on its own, and (on hover or expand) the exact error — plus a
 * "Retry now" that clears every backoff and runs an ingest pass immediately.
 */
export function KnowledgeHealthStrip() {
  const { health, retrying, retry } = useKnowledgeHealth()
  const [expanded, setExpanded] = useState(false)
  const lines = useMemo(() => describeKnowledgeHealth(health), [health])
  if (lines.length === 0) return null
  const problems = lines.filter((l) => l.error)
  const canRetry = !!health?.enabled || lines.some((l) => l.tone === 'warn' || l.tone === 'error')

  const onRetry = (): void => {
    void retry().then((ok) =>
      ok
        ? pushToast('Knowledge ingest restarted', 'success')
        : pushToast('Could not restart the knowledge ingest — see the log', 'error')
    )
  }

  return (
    <div className="cdx-kh" role="status" aria-live="polite" aria-label="Knowledge system health">
      <div className="cdx-kh__row">
        {lines.map((l) => (
          <HealthPill key={l.key} line={l} />
        ))}
        <div className="cdx-kh__spacer" />
        {problems.length > 0 && (
          <button
            type="button"
            className="cdx-kh__btn cdx-kh__btn--ghost"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-controls="cdx-kh-details"
          >
            {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            {expanded ? 'Hide details' : `Details (${problems.length})`}
          </button>
        )}
        {canRetry && (
          <button
            type="button"
            className="cdx-kh__btn"
            onClick={onRetry}
            disabled={retrying}
            title="Clear every backoff and run the knowledge ingest now"
          >
            <RotateCcw size={12} className={retrying ? 'spin' : ''} />
            {retrying ? 'Retrying…' : 'Retry now'}
          </button>
        )}
      </div>
      {expanded && problems.length > 0 && (
        <ul id="cdx-kh-details" className="cdx-kh__details">
          {problems.map((l) => (
            <li key={l.key}>
              <strong>{l.title}:</strong> <span>{l.error}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function HealthPill({ line }: { line: HealthLine }) {
  const tip = [line.title, line.label, line.detail, line.error].filter(Boolean).join(' — ')
  return (
    <span className={`cdx-kh__pill cdx-kh__pill--${line.tone}`} title={tip}>
      <span className="cdx-kh__dot" aria-hidden="true" />
      <span className="cdx-kh__title">{line.title}</span>
      <span className="cdx-kh__label">{line.label}</span>
      {line.detail && <span className="cdx-kh__detail">{line.detail}</span>}
    </span>
  )
}
