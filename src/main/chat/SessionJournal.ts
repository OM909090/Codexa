/**
 * Append-only, crash-safe session history journal.
 *
 * WHY THIS EXISTS
 * ───────────────
 * {@link SessionService} is a DUAL WRITER: every turn is pushed to the in-memory
 * transcript AND persisted to SQLite. The SQLite write is SYNCHRONOUS on the main
 * process and its failure is deliberately swallowed (so a persistence hiccup
 * cannot cascade into the running turn). The cost of that safety was a silent
 * data-loss path: a swallowed write means the message is in memory for this
 * session but GONE after a restart, surfaced only as a one-off warning.
 *
 * This journal is the durable belt-and-suspenders, modelled on grok-build's
 * append-only JSONL history. Each persisted message is FIRST appended here as one
 * JSON line — a cheap, atomic-ish append that does not depend on the SQLite write
 * succeeding. If the SQLite write later fails, the message still exists in the
 * journal, and {@link SessionService.checkDivergence} can re-drive it into the
 * store (self-heal) instead of only warning.
 *
 * It is intentionally simple and best-effort: one file per session under
 * `<dataDir>/session-journal/<sessionId>.jsonl`, no rotation (sessions are
 * finite), every operation wrapped so a journal failure never breaks a turn.
 */
import { mkdirSync, appendFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { dataSubdir, chmodIfPosix } from '../core/paths'
import { createLogger } from '@shared/logger'

const log = createLogger('chat:journal')

/** Per-message content cap in the journal (matches the in-memory MAX_MESSAGE_CONTENT). */
const MAX_CONTENT = 524_288 // 512 KiB

/** One durable journal row. */
export interface JournalRow {
  role: 'user' | 'assistant' | 'system'
  content: string
  meta?: string
}

interface JournalLine extends JournalRow {
  /** Append time (ms epoch) — diagnostic only. */
  t: number
}

/** Filesystem-safe file stem for a session id. */
function safeId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 200)
}

export class SessionJournal {
  private readonly dir: string
  /** Sessions whose directory we've already ensured, to skip repeated mkdir. */
  private readonly ensured = new Set<string>()

  constructor(dir?: string) {
    this.dir = dir ?? dataSubdir('session-journal')
  }

  private ensureDir(): void {
    if (this.ensured.has(this.dir)) return
    try {
      mkdirSync(this.dir, { recursive: true })
      try {
        chmodIfPosix(this.dir, 0o700)
      } catch {
        /* perms best-effort */
      }
      this.ensured.add(this.dir)
    } catch (err) {
      log.warn('failed to create session-journal dir', err)
    }
  }

  private fileFor(sessionId: string): string {
    return path.join(this.dir, `${safeId(sessionId)}.jsonl`)
  }

  /** Append one message durably. Best-effort — a failure is logged, never thrown. */
  append(row: { sessionId: string; role: 'user' | 'assistant' | 'system'; content: string; meta?: string }): void {
    try {
      this.ensureDir()
      const content = row.content.length > MAX_CONTENT ? row.content.slice(0, MAX_CONTENT) : row.content
      const line: JournalLine = { t: Date.now(), role: row.role, content, ...(row.meta ? { meta: row.meta } : {}) }
      const file = this.fileFor(row.sessionId)
      const created = !existsSync(file)
      appendFileSync(file, JSON.stringify(line) + '\n', 'utf8')
      if (created) {
        try {
          chmodIfPosix(file, 0o600)
        } catch {
          /* perms best-effort */
        }
      }
    } catch (err) {
      log.warn('session journal append failed', row.sessionId, err)
    }
  }

  /** Read the whole ordered journal for a session (used by divergence repair). */
  readAll(sessionId: string): JournalRow[] {
    try {
      const file = this.fileFor(sessionId)
      if (!existsSync(file)) return []
      const text = readFileSync(file, 'utf8')
      const rows: JournalRow[] = []
      for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        try {
          const parsed = JSON.parse(line) as JournalLine
          if (parsed && typeof parsed.content === 'string' && (parsed.role === 'user' || parsed.role === 'assistant' || parsed.role === 'system')) {
            rows.push({ role: parsed.role, content: parsed.content, ...(parsed.meta ? { meta: parsed.meta } : {}) })
          }
        } catch {
          /* skip a corrupt line rather than failing the whole read */
        }
      }
      return rows
    } catch (err) {
      log.warn('session journal read failed', sessionId, err)
      return []
    }
  }

  /** Delete a session's journal (session deleted, transcript cleared, or reverted). */
  clear(sessionId: string): void {
    try {
      const file = this.fileFor(sessionId)
      if (existsSync(file)) unlinkSync(file)
    } catch (err) {
      log.warn('session journal clear failed', sessionId, err)
    }
  }
}
