import { randomUUID } from 'node:crypto'
import { ORCHESTRATOR_ID, type SwarmDocEntry } from '@shared/swarm'
import { swallow } from '@shared/swallow'

/**
 * The shared progress document — the swarm's coordination surface.
 *
 * Every participant (the orchestrator and each agent) reads and writes here.
 * Three properties make it usable by concurrent writers:
 *
 *  • APPEND-ONLY. Entries are never edited in place. A mutable document shared
 *    by parallel writers is a lost-update bug by construction, and the history
 *    is exactly what "track progress" means.
 *
 *  • REVISION-NUMBERED. One monotonic counter across the run. Each agent keeps a
 *    cursor; {@link since} returns precisely the entries it has not seen. That
 *    is the awareness channel — an agent learns what its peers changed at its
 *    next step boundary, without re-reading files or being handed the whole doc.
 *
 *  • AUTHORED + REFERENCED. Every entry records who wrote it and which files it
 *    is about, so "who decided this and where" is always answerable, and the
 *    panel can show the document as a real audit trail.
 *
 * Bounded: entries past {@link MAX_ENTRIES} are dropped oldest-first. The
 * revision counter never rewinds, so a cursor stays valid after a trim — an
 * agent simply misses evicted entries rather than re-reading the whole document.
 */

/** Ceiling on retained entries (a long run must stay memory-safe). */
const MAX_ENTRIES = 600
/** Hard cap per entry body so one agent cannot flood every peer's context. */
const MAX_BODY_CHARS = 4_000
/** Cap on entries handed to an agent in one awareness injection. */
const MAX_AWARENESS_ENTRIES = 12
/** Char budget for one awareness injection — bounded context, always. */
const MAX_AWARENESS_CHARS = 3_000

export interface SwarmDocWrite {
  section: string
  author: string
  title: string
  body: string
  refs?: string[]
}

/** Persistence seam. Null = in-memory only (no database). */
export interface SwarmDocPersistence {
  appendEntry(entry: SwarmDocEntry): void
  entriesFor(runId: string, limit: number): SwarmDocEntry[]
}

export class SwarmDoc {
  private entries: SwarmDocEntry[] = []
  private rev = 0

  constructor(
    private readonly runId: string,
    private readonly store?: SwarmDocPersistence | null
  ) {}

  /** Current revision — the awareness high-water mark. */
  get revision(): number {
    return this.rev
  }

  /** Everything retained, oldest → newest. */
  all(): SwarmDocEntry[] {
    return this.entries.map((e) => ({ ...e }))
  }

  /**
   * Append an entry and return it. The returned `rev` is the new document
   * revision, which the caller uses as the writer's own cursor (an agent is
   * never made "aware" of its own write).
   */
  append(write: SwarmDocWrite): SwarmDocEntry {
    const entry: SwarmDocEntry = {
      id: randomUUID(),
      runId: this.runId,
      section: normaliseSection(write.section),
      author: (write.author || ORCHESTRATOR_ID).trim() || ORCHESTRATOR_ID,
      title: clamp(write.title || 'note', 160),
      body: clamp(write.body ?? '', MAX_BODY_CHARS),
      refs: dedupe((write.refs ?? []).map((r) => clamp(r, 300)).filter(Boolean)).slice(0, 24),
      rev: ++this.rev,
      at: Date.now()
    }
    this.entries.push(entry)
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES)
    // Best-effort durability: an unavailable store must never break coordination.
    try {
      this.store?.appendEntry(entry)
    } catch (err) {
      // The in-memory document is authoritative for the live run, so a failed
      // write costs post-restart history rather than correctness ??? but a store
      // that has stopped accepting entries must still be countable.
      swallow(err, 'swarm.doc_persist_failed', { rev: entry.rev }, 'warn')
    }
    return entry
  }

  /** Entries strictly newer than `cursor`, optionally excluding one author. */
  since(cursor: number, excludeAuthor?: string): SwarmDocEntry[] {
    return this.entries.filter((e) => e.rev > cursor && (!excludeAuthor || e.author !== excludeAuthor))
  }

  /** Entries in one section, newest first. */
  section(section: string, limit = 20): SwarmDocEntry[] {
    const key = normaliseSection(section)
    return this.entries
      .filter((e) => e.section === key)
      .slice(-limit)
      .reverse()
      .map((e) => ({ ...e }))
  }

  /**
   * The awareness block for one agent: what its peers have recorded since its
   * cursor, rendered compactly and bounded. Returns null when there is nothing
   * new, so the caller injects nothing rather than an empty header.
   */
  awarenessFor(agentId: string, cursor: number): { text: string; rev: number } | null {
    const fresh = this.since(cursor, agentId)
    if (fresh.length === 0) return null
    const rev = this.rev
    // Newest entries matter most, but read chronologically; take the tail then
    // restore order.
    const chosen = fresh.slice(-MAX_AWARENESS_ENTRIES)
    const lines: string[] = []
    let used = 0
    for (const e of chosen) {
      const refs = e.refs.length > 0 ? ` [${e.refs.slice(0, 4).join(', ')}]` : ''
      const line = `- (${e.section}) ${e.author}: ${e.title}${refs}\n  ${collapse(e.body, 320)}`
      if (used + line.length > MAX_AWARENESS_CHARS) break
      lines.push(line)
      used += line.length
    }
    if (lines.length === 0) return { text: '', rev }
    const omitted = fresh.length - lines.length
    const tail = omitted > 0 ? `\n(${omitted} earlier update(s) omitted — call swarm_read_doc for the full record.)` : ''
    return {
      text:
        `SHARED PROGRESS DOCUMENT — new since you last looked (revision ${rev}). ` +
        `Your peers recorded this; treat it as fact and do NOT redo their work:\n${lines.join('\n')}${tail}`,
      rev
    }
  }

  /** Rendered document for a human or for the orchestrator's own context. */
  render(limit = 60): string {
    if (this.entries.length === 0) return 'The shared progress document is empty.'
    const rows = this.entries.slice(-limit).map((e) => {
      const refs = e.refs.length > 0 ? ` [${e.refs.slice(0, 6).join(', ')}]` : ''
      return `#${e.rev} (${e.section}) ${e.author} — ${e.title}${refs}\n${collapse(e.body, 600)}`
    })
    return `SHARED PROGRESS DOCUMENT (revision ${this.rev}):\n\n${rows.join('\n\n')}`
  }

  /** Rehydrate from durable storage (panel reopened after a restart). */
  hydrate(): void {
    if (!this.store || this.entries.length > 0) return
    try {
      const rows = this.store.entriesFor(this.runId, MAX_ENTRIES)
      if (rows.length === 0) return
      this.entries = rows
      this.rev = rows.reduce((m, e) => Math.max(m, e.rev), 0)
    } catch (err) {
      // An unreadable store leaves an empty document — the run still works, it
      // just starts without the previous session's coordination history.
      swallow(err, 'swarm.doc_hydrate_failed', { runId: this.runId }, 'warn')
    }
  }
}

function normaliseSection(raw: string): string {
  const s = (raw || 'progress').trim().toLowerCase().replace(/[^a-z0-9:_-]/g, '-')
  return s.slice(0, 40) || 'progress'
}

function clamp(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function collapse(s: string, max: number): string {
  const one = (s || '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)]
}
