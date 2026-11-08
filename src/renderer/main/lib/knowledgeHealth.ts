import type { EmbeddingHealth, FabricBackendHealth, FabricIngestHealth, KnowledgeHealth, UnifiedSourceHealth } from '@shared/ipc'

export type HealthTone = 'ok' | 'busy' | 'warn' | 'error' | 'off'

export interface HealthLine {
  key: 'recall' | 'vector' | 'graph' | 'ingest' | 'archive'
  title: string
  tone: HealthTone
  /** Short state word shown on the pill ("Ready", "Paused 2m"…). */
  label: string
  /** One-line detail (counts, host). */
  detail?: string
  /** Full error text for the tooltip / details row. */
  error?: string
}

/** "in 45s" / "in 3m" / "now" for an epoch deadline. Pure. */
export function untilLabel(at: number | undefined, now = Date.now()): string {
  if (!at) return ''
  const s = Math.max(0, Math.round((at - now) / 1000))
  if (s <= 1) return 'now'
  if (s < 90) return `in ${s}s`
  const m = Math.round(s / 60)
  if (m < 90) return `in ${m}m`
  return `in ${Math.round(m / 60)}h`
}

function count(n: number | undefined): string {
  const v = n ?? 0
  return v >= 10_000 ? `${Math.round(v / 1000)}k` : v.toLocaleString()
}

/** The local embedder → one line. Pure. */
export function describeEmbedder(e: EmbeddingHealth | undefined, now = Date.now()): HealthLine {
  const title = 'Semantic recall'
  if (!e || !e.enabled || e.state === 'off') {
    // No Settings tab holds this switch any more (Limits was removed) — point
    // at the real key rather than a page that does not exist.
    return { key: 'recall', title, tone: 'off', label: 'Off', detail: 'lexical recall only — set limits.semanticRecall to true in settings.json' }
  }
  const vectors = e.cachedVectors !== undefined ? `${count(e.cachedVectors)} vectors` : undefined
  const queue = e.queuedTexts > 0 ? `${count(e.queuedTexts)} queued` : undefined
  const detail = [vectors, queue].filter(Boolean).join(' · ') || undefined
  switch (e.state) {
    case 'ready':
      return { key: 'recall', title, tone: e.busy || e.queuedTexts > 0 ? 'busy' : 'ok', label: e.busy ? 'Indexing' : 'Ready', detail }
    case 'idle':
      return { key: 'recall', title, tone: 'ok', label: 'Idle', detail }
    case 'starting':
      return { key: 'recall', title, tone: 'busy', label: 'Loading model', detail }
    case 'cooldown':
      return {
        key: 'recall',
        title,
        tone: 'warn',
        label: `Paused, retry ${untilLabel(e.retryAt, now)}`.trim(),
        detail,
        ...(e.lastError ? { error: e.lastError } : {})
      }
    case 'unavailable':
      return {
        key: 'recall',
        title,
        tone: 'error',
        label: 'Unavailable',
        detail: e.retryAt ? `re-checking ${untilLabel(e.retryAt, now)}` : detail,
        ...(e.lastError ? { error: e.lastError } : {})
      }
    default:
      return { key: 'recall', title, tone: 'off', label: 'Stopped', detail }
  }
}

/** One fabric backend → one line. Pure. */
export function describeBackend(
  key: 'vector' | 'graph',
  title: string,
  b: FabricBackendHealth | undefined,
  now = Date.now()
): HealthLine {
  if (!b || !b.configured || b.state === 'off') {
    return { key, title, tone: 'off', label: 'Off', ...(b?.detail ? { detail: b.detail } : {}) }
  }
  const error = b.lastError ? { error: b.lastError } : {}
  switch (b.state) {
    case 'ready':
      return { key, title, tone: 'ok', label: 'Connected', ...(b.detail ? { detail: b.detail } : {}) }
    case 'connecting':
      return { key, title, tone: 'busy', label: 'Connecting', ...(b.detail ? { detail: b.detail } : {}) }
    case 'backoff':
      return { key, title, tone: 'warn', label: `Retrying ${untilLabel(b.retryAt, now)}`.trim(), ...(b.detail ? { detail: b.detail } : {}), ...error }
    case 'unavailable':
    default:
      return { key, title, tone: 'error', label: 'Unreachable', ...(b.detail ? { detail: b.detail } : {}), ...error }
  }
}

/** Ingest progress → one line. Pure. */
export function describeIngest(i: FabricIngestHealth | undefined, now = Date.now()): HealthLine {
  const title = 'Ingest'
  if (!i || (!i.vector.enabled && !i.graph.enabled)) return { key: 'ingest', title, tone: 'off', label: 'Idle' }
  const parts: string[] = []
  if (i.vector.enabled) parts.push(`${count(i.vector.indexed)} indexed`)
  if (i.graph.enabled) {
    parts.push(`${count(i.graph.inserted)} graphed`)
    if (i.graph.duplicates > 0) parts.push(`${count(i.graph.duplicates)} already known`)
    if (i.graph.rejected > 0) parts.push(`${count(i.graph.rejected)} skipped`)
  }
  if (i.sessionsPending > 0) parts.push(`${i.sessionsPending} sessions queued`)
  const paused = [i.vector.pausedUntil, i.graph.pausedUntil].filter((t): t is number => !!t && t > now)
  const err = i.graph.lastError ?? i.vector.lastError
  if (paused.length > 0) {
    return {
      key: 'ingest',
      title,
      tone: 'warn',
      label: `Paused, resumes ${untilLabel(Math.min(...paused), now)}`,
      detail: parts.join(' · '),
      ...(err ? { error: err } : {})
    }
  }
  return {
    key: 'ingest',
    title,
    tone: i.running ? 'busy' : 'ok',
    label: i.running ? 'Running' : i.sessionsPending > 0 ? 'Backfilling' : 'Up to date',
    detail: parts.join(' · ') || undefined
  }
}

/** The unified source archive → one line. Pure. */
export function describeArchive(u: UnifiedSourceHealth | undefined, now = Date.now()): HealthLine {
  const title = 'Archive'
  void now
  if (!u) return { key: 'archive', title, tone: 'off', label: 'Off' }
  const pending = u.assetsPending
  const unsupported = u.assetsUnsupported
  const assetParts: string[] = [`${count(u.assetsPending + u.assetsCompleted + unsupported + u.assetsOther)} assets`]
  if (unsupported > 0) assetParts.push(`${count(unsupported)} unsupported`)
  if (pending > 0) assetParts.push(`${count(pending)} unextracted`)
  const detail = `${count(u.sourcesTotal)} sources (${count(u.sourcesLast24h)} in 24h) · ${assetParts.join(', ')} — no extractor runs`
  return {
    key: 'archive',
    title,
    tone: 'ok',
    label: u.sourcesLast24h > 0 ? 'Recording' : u.sourcesTotal > 0 ? 'Idle' : 'Empty',
    detail,
  }
}
/** The whole strip, in display order. Pure. */
export function describeKnowledgeHealth(h: KnowledgeHealth | null, now = Date.now()): HealthLine[] {
  if (!h) return []
  const lines: HealthLine[] = [describeEmbedder(h.embeddings, now)]
  if (h.enabled) {
    lines.push(describeBackend('vector', 'Vector index', h.qdrant, now))
    lines.push(describeBackend('graph', 'Graph RAG', h.lightrag, now))
    lines.push(describeIngest(h.ingest, now))
  }
  lines.push(describeArchive(h.unifiedSource, now))
  return lines
}
