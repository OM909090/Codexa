import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createLogger } from '@shared/logger'
import { swallow } from '@shared/swallow'
import { isHardIsolatedWorkspace, isOwnerWorkspace, type WorkspaceId } from '@shared/types'
import type {
  FabricIngestStatus,
  GraphInsertOutcome,
  IKnowledgeFabric,
  IKnowledgeFabricIngestor,
  IngestDoc
} from '../../contracts'
import { lightRagFileSource } from './LightRagBackend'

const log = createLogger('kg:fabric:ingest')

/** Max sessions PROCESSED per pass (bounds the work per tick). */
const MAX_SESSIONS_PER_PASS = 4
/**
 * How deep into session history a pass may LOOK for un-ingested content.
 * `listSessions` returns most-recent-first; scanning deep but processing a
 * bounded number is what lets old history backfill over successive passes.
 */
const MAX_SESSIONS_SCANNED = 400
/** New messages per session per pass, per leg. Vectors are local and cheap;
 *  graph extraction runs on the owner's LLM, so it takes smaller bites. */
const MAX_VECTOR_MSGS_PER_SESSION = 120
const MAX_GRAPH_MSGS_PER_SESSION = 40
/** Skip trivial messages (a bare "ok", an empty tool echo). */
const MIN_CHARS = 16
/** Cap the per-document size handed to LightRAG. */
const MAX_BATCH_CHARS = 24_000
/** Minimum spacing between passes (the bus trigger + timer must not double-run). */
const MIN_INTERVAL_MS = 15_000
/** Periodic backfill/refresh cadence. */
const PERIODIC_MS = 45_000
/** Delay after start before the first (boot catch-up) pass. */
const BOOT_DELAY_MS = 10_000
/** Per-leg backoff after a failure: 1 min, 2, 4 … 30 min. */
const LEG_BACKOFF_BASE_MS = 60_000
const LEG_BACKOFF_MAX_MS = 30 * 60_000
/** Cursor file format version (v1 was `{ [sessionId]: number }`). */
const CURSOR_VERSION = 2

/** The narrow slice of the corpus the ingestor reads (KnowledgePersistence satisfies it). */
export interface MessageCorpusReader {
  listSessions(limit: number): Array<{ id: string; title: string; workspace: WorkspaceId; createdAt: number }>
  messagesForSessionAfter(
    sessionId: string,
    afterId: number,
    limit: number
  ): Array<{ id: number; sessionId: string; role: string; content: string; createdAt: number }>
}

/**
 * Per-session progress, one cursor PER LEG. They used to share one cursor that
 * only advanced when BOTH legs succeeded — so a LightRAG conflict made the
 * vector leg re-embed the same messages on every pass (burning the local
 * embedder into timeouts), and a Qdrant hiccup re-posted the same graph text.
 *
 *  - `v`   last message id indexed into Qdrant
 *  - `g`   last message id ingested into LightRAG
 *  - `gTo` upper bound of a graph WINDOW still in progress. Pinned so a retry
 *          re-sends exactly the same chunks (which LightRAG then recognises as
 *          duplicates) instead of a re-cut window that would duplicate content.
 */
export interface SessionCursor {
  v: number
  g: number
  gTo?: number
}

interface CursorFile {
  version: number
  sessions: Record<string, SessionCursor>
}

interface LegState {
  pausedUntil: number
  delayMs: number
  lastError?: string
}

/** Migrate any cursor payload (v1 number map or v2) to the v2 shape. Pure. */
export function migrateCursors(raw: unknown): Record<string, SessionCursor> {
  const out: Record<string, SessionCursor> = {}
  if (!raw || typeof raw !== 'object') return out
  const obj = raw as Record<string, unknown>
  // v2: { version: 2, sessions: { id: {v,g,gTo?} } }
  if (typeof obj.version === 'number' && obj.sessions && typeof obj.sessions === 'object') {
    for (const [id, c] of Object.entries(obj.sessions as Record<string, unknown>)) {
      if (!c || typeof c !== 'object') continue
      const cc = c as Record<string, unknown>
      const v = Number(cc.v)
      const g = Number(cc.g)
      const gTo = Number(cc.gTo)
      out[id] = {
        v: Number.isFinite(v) && v > 0 ? Math.floor(v) : 0,
        g: Number.isFinite(g) && g > 0 ? Math.floor(g) : 0,
        ...(Number.isFinite(gTo) && gTo > 0 ? { gTo: Math.floor(gTo) } : {})
      }
    }
    return out
  }
  // v1: { [sessionId]: number } — a v1 cursor only ever advanced when BOTH legs
  // had succeeded, so it is a valid position for both.
  for (const [id, n] of Object.entries(obj)) {
    const num = Number(n)
    if (Number.isFinite(num) && num > 0) out[id] = { v: Math.floor(num), g: Math.floor(num) }
  }
  return out
}

/** One-line, never-empty description of an unknown failure. */
function describe(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  if (typeof err === 'string') return err
  try {
    return JSON.stringify(err) ?? String(err)
  } catch (stringifyErr) {
    void stringifyErr
    return String(err)
  }
}

/**
 * KNOWLEDGE FABRIC INGESTOR — feeds actual CONVERSATION CONTENT into the fabric.
 *
 *   • per MESSAGE → Qdrant (local dense+sparse embedding — free, fine-grained
 *                   semantic recall of what was actually said);
 *   • per SESSION WINDOW → LightRAG (one or more bounded documents → graph
 *                   entity/relationship extraction on the configured LLM).
 *
 * INCREMENTAL (persisted per-leg cursors, atomically written), BOUNDED (caps
 * above), THROTTLED, and SELF-HEALING: each leg classifies every failure —
 * a duplicate is success, a permanently-rejected document is skipped (never
 * retried forever), backpressure and outages pause ONLY that leg with
 * exponential backoff while the other keeps going. Owner conversations are
 * marked `ownerPrivate`; the external WhatsApp surface is never ingested.
 */
export class KnowledgeFabricIngestor implements IKnowledgeFabricIngestor {
  private timer: ReturnType<typeof setInterval> | null = null
  private bootTimer: ReturnType<typeof setTimeout> | null = null
  private running = false
  private lastRunAt = 0
  private lastPassAt: number | undefined
  private lastPassMs: number | undefined
  private sessionsPending = 0
  private readonly legs: { vector: LegState; graph: LegState } = {
    vector: { pausedUntil: 0, delayMs: 0 },
    graph: { pausedUntil: 0, delayMs: 0 }
  }
  private readonly counters = { indexed: 0, inserted: 0, duplicates: 0, rejected: 0 }
  /** Rejections already logged (so a bad document warns once, not per pass). */
  private readonly warnedRejections = new Set<string>()

  constructor(
    private readonly fabric: IKnowledgeFabric,
    private readonly store: MessageCorpusReader,
    private readonly cursorPath: string,
    private readonly isEnabled: () => boolean,
    private readonly now: () => number = Date.now
  ) {}

  /** Begin periodic backfill + a boot catch-up. Idempotent. */
  start(): void {
    if (this.timer) return
    const trigger = (): void => {
      this.runPass().catch((err) => swallow(err, 'kg.fabric.ingest_pass_failed'))
    }
    this.bootTimer = setTimeout(trigger, BOOT_DELAY_MS)
    this.timer = setInterval(trigger, PERIODIC_MS)
    this.timer.unref?.()
    this.bootTimer.unref?.()
  }

  dispose(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer)
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.bootTimer = null
  }

  status(): FabricIngestStatus {
    const t = this.now()
    let vectorOn = false
    let graphOn = false
    try {
      vectorOn = this.isEnabled() && this.fabric.vectorIngestEnabled()
      graphOn = this.isEnabled() && this.fabric.graphIngestEnabled()
    } catch (err) {
      swallow(err, 'kg.fabric.status_probe_failed')
    }
    return {
      running: this.running,
      ...(this.lastPassAt ? { lastPassAt: this.lastPassAt } : {}),
      ...(this.lastPassMs !== undefined ? { lastPassMs: this.lastPassMs } : {}),
      sessionsPending: this.sessionsPending,
      vector: {
        enabled: vectorOn,
        indexed: this.counters.indexed,
        ...(this.legs.vector.pausedUntil > t ? { pausedUntil: this.legs.vector.pausedUntil } : {}),
        ...(this.legs.vector.lastError ? { lastError: this.legs.vector.lastError } : {})
      },
      graph: {
        enabled: graphOn,
        inserted: this.counters.inserted,
        duplicates: this.counters.duplicates,
        rejected: this.counters.rejected,
        ...(this.legs.graph.pausedUntil > t ? { pausedUntil: this.legs.graph.pausedUntil } : {}),
        ...(this.legs.graph.lastError ? { lastError: this.legs.graph.lastError } : {})
      }
    }
  }

  /** Clear backoff and run immediately (the Knowledge view's "Retry now"). */
  async retryNow(): Promise<void> {
    this.legs.vector.pausedUntil = 0
    this.legs.graph.pausedUntil = 0
    this.lastRunAt = 0
    await this.runPass()
  }

  private pause(leg: 'vector' | 'graph', reason: string, retryAfterMs?: number): void {
    const s = this.legs[leg]
    s.delayMs = Math.min(LEG_BACKOFF_MAX_MS, s.delayMs > 0 ? s.delayMs * 2 : LEG_BACKOFF_BASE_MS)
    const wait = Math.max(retryAfterMs ?? 0, s.delayMs)
    s.pausedUntil = this.now() + wait
    if (s.lastError !== reason) log.warn(`${leg} ingest paused for ${Math.round(wait / 1000)}s: ${reason}`)
    s.lastError = reason
  }

  private recovered(leg: 'vector' | 'graph'): void {
    const s = this.legs[leg]
    if (s.lastError) log.info(`${leg} ingest recovered`)
    s.delayMs = 0
    s.pausedUntil = 0
    s.lastError = undefined
  }

  /** One bounded, single-flight, throttled ingest pass. Safe to call repeatedly
   *  (from the periodic timer AND the `knowledge:changed` bus trigger). */
  async runPass(): Promise<void> {
    if (this.running) return
    let vectorOn = false
    let graphOn = false
    try {
      if (!this.isEnabled() || !this.fabric.enabled()) return
      vectorOn = this.fabric.vectorIngestEnabled()
      graphOn = this.fabric.graphIngestEnabled()
    } catch (err) {
      swallow(err, 'kg.fabric.enable_check_failed')
      return
    }
    if (!vectorOn && !graphOn) return
    const started = this.now()
    if (started - this.lastRunAt < MIN_INTERVAL_MS) return
    this.running = true
    this.lastRunAt = started
    try {
      const cursors = this.loadCursors()
      let changed = false
      let processed = 0
      let pending = 0
      for (const session of this.store.listSessions(MAX_SESSIONS_SCANNED)) {
        // External (WhatsApp) surfaces are never ingested into the owner's fabric.
        if (isHardIsolatedWorkspace(session.workspace)) continue
        const t = this.now()
        const vectorActive = vectorOn && this.legs.vector.pausedUntil <= t
        const graphActive = graphOn && this.legs.graph.pausedUntil <= t
        if (!vectorActive && !graphActive) break
        const cur: SessionCursor = { v: 0, g: 0, ...(cursors[session.id] ?? {}) }

        const vMsgs = vectorActive ? this.store.messagesForSessionAfter(session.id, cur.v, MAX_VECTOR_MSGS_PER_SESSION) : []
        let gMsgs = graphActive ? this.store.messagesForSessionAfter(session.id, cur.g, MAX_GRAPH_MSGS_PER_SESSION) : []
        if (cur.gTo !== undefined && graphActive) {
          const pinned = cur.gTo
          const inWindow = gMsgs.filter((m) => m.id <= pinned)
          if (inWindow.length === 0) {
            // The pinned window's messages are gone (a revert truncated the
            // session). Release the pin so the leg can never wedge on it.
            cur.g = pinned
            delete cur.gTo
            cursors[session.id] = cur
            changed = true
            gMsgs = []
          } else {
            gMsgs = inWindow
          }
        }
        if (vMsgs.length === 0 && gMsgs.length === 0) continue
        if (processed >= MAX_SESSIONS_PER_PASS) {
          pending++
          continue
        }
        processed++

        const owner = isOwnerWorkspace(session.workspace)
        const title = sanitizeTitle(session.title)
        let advanced = false

        // ── vector leg ────────────────────────────────────────────────────
        const lastVMsg = vMsgs[vMsgs.length - 1]
        if (lastVMsg) {
          const docs = vMsgs
            .filter((m) => (m.content || '').trim().length >= MIN_CHARS)
            .map((m) => messageDoc(session, title, owner, m))
          const out = docs.length > 0 ? await this.fabric.indexVectors(docs) : { status: 'indexed' as const, count: 0 }
          if (out.status === 'indexed') {
            cur.v = lastVMsg.id
            this.counters.indexed += out.count
            advanced = true
            this.recovered('vector')
          } else if (out.status === 'unavailable') {
            this.pause('vector', out.reason)
          }
          // 'disabled' (switched off mid-pass): leave the cursor for later.
        }

        // ── graph leg ─────────────────────────────────────────────────────
        const firstGMsg = gMsgs[0]
        const lastGMsg = gMsgs[gMsgs.length - 1]
        if (firstGMsg && lastGMsg && this.legs.graph.pausedUntil <= this.now()) {
          const windowFrom = firstGMsg.id
          const windowTo = cur.gTo ?? lastGMsg.id
          const parts = gMsgs
            .filter((m) => (m.content || '').trim().length >= MIN_CHARS)
            .map((m) => `[${m.role}] ${(m.content || '').trim()}`)
          const lastAt = lastGMsg.createdAt
          const chunks = chunkParts(parts, MAX_BATCH_CHARS)
          let complete = true
          for (const [i, chunk] of chunks.entries()) {
            const id = `session:${session.id}:${windowFrom}-${windowTo}:${i}`
            const doc: IngestDoc = {
              id,
              fileSource: lightRagFileSource(id),
              text: chunk,
              title,
              type: 'conversation',
              workspace: session.workspace,
              scope: session.workspace,
              sessionId: session.id,
              // The window's own timestamp, NOT "now": the text (and its origin
              // header) must be byte-identical on a retry so LightRAG's
              // content-hash dedup recognises it.
              createdAt: lastAt,
              ownerPrivate: owner,
              provenance: `session:${session.id}`
            }
            const outcome = await this.fabric.insertGraph(doc)
            if (!this.applyGraphOutcome(id, outcome)) {
              complete = false
              break
            }
          }
          if (complete) {
            cur.g = windowTo
            delete cur.gTo
            advanced = true
          } else if (cur.gTo === undefined && chunks.length > 0) {
            // Pin the window so the retry re-sends exactly these chunks.
            cur.gTo = windowTo
            advanced = true
          }
        }

        if (advanced) {
          cursors[session.id] = cur
          changed = true
        }
      }
      this.sessionsPending = pending
      if (changed) this.saveCursors(cursors)
    } catch (err) {
      log.warn('fabric ingest pass failed', describe(err))
    } finally {
      this.running = false
      this.lastPassAt = this.now()
      this.lastPassMs = this.lastPassAt - started
    }
  }

  /** Book-keep one graph outcome. Returns false when the leg must stop for now. */
  private applyGraphOutcome(docId: string, outcome: GraphInsertOutcome): boolean {
    switch (outcome.status) {
      case 'inserted':
        this.counters.inserted++
        this.recovered('graph')
        return true
      case 'duplicate':
        this.counters.duplicates++
        this.recovered('graph')
        return true
      case 'rejected':
        // Permanent for THIS document: skip it and move on. Retrying a payload
        // the server will never accept is what turned 422s into an infinite loop.
        this.counters.rejected++
        if (!this.warnedRejections.has(docId)) {
          this.warnedRejections.add(docId)
          if (this.warnedRejections.size > 500) this.warnedRejections.clear()
          log.warn('graph ingest skipped a document the server rejected', { doc: docId, reason: outcome.reason })
        }
        return true
      case 'busy':
        this.pause('graph', outcome.reason, outcome.retryAfterMs)
        return false
      case 'unavailable':
        this.pause('graph', outcome.reason)
        return false
      case 'disabled':
        return false
    }
  }

  private loadCursors(): Record<string, SessionCursor> {
    try {
      if (existsSync(this.cursorPath)) {
        return migrateCursors(JSON.parse(readFileSync(this.cursorPath, 'utf8')) as unknown)
      }
    } catch (err) {
      log.warn('ingest cursor unreadable — starting over (duplicates are recognised, nothing is lost)', describe(err))
    }
    return {}
  }

  /** Atomic write (tmp + rename): a crash mid-write can never corrupt progress. */
  private saveCursors(cursors: Record<string, SessionCursor>): void {
    try {
      mkdirSync(dirname(this.cursorPath), { recursive: true })
      const payload: CursorFile = { version: CURSOR_VERSION, sessions: cursors }
      const tmp = `${this.cursorPath}.tmp`
      writeFileSync(tmp, JSON.stringify(payload))
      renameSync(tmp, this.cursorPath)
    } catch (err) {
      log.warn('ingest cursor save failed', describe(err))
    }
  }
}

/** Session titles become LightRAG/Qdrant display labels: strip control chars. */
function sanitizeTitle(title: string): string {
  const t = (title || 'session').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return (t || 'session').slice(0, 200)
}

function messageDoc(
  session: { id: string; workspace: WorkspaceId },
  title: string,
  owner: boolean,
  m: { id: number; role: string; content: string; createdAt: number }
): IngestDoc {
  return {
    id: `msg:${m.id}`,
    text: (m.content || '').trim(),
    title: `${title} · ${m.role}`,
    type: 'conversation',
    workspace: session.workspace,
    scope: session.workspace,
    sessionId: session.id,
    createdAt: m.createdAt,
    ownerPrivate: owner,
    provenance: `message:${m.id}`
  }
}

/**
 * Split rendered messages into documents no larger than `maxChars`, breaking on
 * MESSAGE boundaries so no turn is cut mid-sentence. A single message larger
 * than the cap is hard-split (it cannot fit any other way), so content is
 * bounded per document but never dropped. Pure.
 */
export function chunkParts(parts: string[], maxChars: number): string[] {
  const cap = Math.max(1_000, Math.floor(maxChars))
  const out: string[] = []
  let cur: string[] = []
  let size = 0
  const flush = (): void => {
    if (cur.length > 0) out.push(cur.join('\n\n'))
    cur = []
    size = 0
  }
  for (const part of parts) {
    const text = part ?? ''
    if (!text) continue
    if (text.length > cap) {
      flush()
      for (let i = 0; i < text.length; i += cap) out.push(text.slice(i, i + cap))
      continue
    }
    if (size > 0 && size + text.length + 2 > cap) flush()
    cur.push(text)
    size += text.length + 2
  }
  flush()
  return out
}
