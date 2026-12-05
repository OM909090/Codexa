import type { SessionEntry, SessionMessage } from '@shared/ipc'
import { displayTitle, type SessionMeta } from './sessionMeta'

/**
 * Client-side session search. There is NO backend search API — no
 * `session:search` channel, and `listSessions` only takes a LIMIT (no offset,
 * no query). So search runs over what the renderer already has, plus message
 * text fetched lazily on demand (see `indexSessionMessages`).
 *
 * What is searched, per session:
 *   - display title (including a local rename)
 *   - workspace id + platform + subagent role
 *   - creation date, in several spellings (e.g. "Nov 30", "2026-11-30",
 *     "30 Nov 2026") so a date query can match
 *   - message content + tool names/results, ONLY once that session's messages
 *     have been indexed (lazy, see below) — title matches show immediately,
 *     message matches appear as the index fills in.
 *
 * Matching is multi-token AND: every whitespace-separated token must appear
 * somewhere in the haystack (tokens may match different fields).
 */

/** How many rows the list shows before "Load more" (display cap). */
export const SESSION_PAGE_SIZE = 20
/** Fetch tiers for `listSessions(limit)`: the repo has no offset, so loading
 *  more means re-fetching with a larger limit. */
export const SESSION_FETCH_LIMITS = [50, 100, 200, 500] as const

export function buildSessionHaystack(
  session: SessionEntry,
  meta: SessionMeta,
  messageText = ''
): string {
  const d = new Date(session.createdAt)
  const parts = [
    displayTitle(session, meta),
    session.title,
    session.workspace,
    session.platform ?? '',
    session.agentRole ?? '',
    d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
    d.toDateString(),
    d.toISOString().slice(0, 10),
    messageText
  ]
  return parts.join(' ').toLowerCase()
}

export function matchesSessionQuery(
  session: SessionEntry,
  query: string,
  meta: SessionMeta,
  messageText = ''
): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = buildSessionHaystack(session, meta, messageText)
  return tokens.every((t) => haystack.includes(t))
}

/**
 * Turn a session's messages into searchable text. Content is truncated per
 * message and overall so one long transcript cannot blow up the index:
 * tool arguments/results are included (they carry the tool names and the
 * file/command text a user is most likely to search for) but capped hard.
 */
export function indexSessionMessages(messages: SessionMessage[]): string {
  const chunks: string[] = []
  let total = 0
  for (const m of messages) {
    if (total > 8000) break
    const toolText = [
      ...(m.toolUses ?? []).map((t) => {
        try {
          return JSON.stringify(t)
        } catch {
          return ''
        }
      }),
      ...(m.toolResults ?? []).map((t) => {
        try {
          return JSON.stringify(t)
        } catch {
          return ''
        }
      })
    ].join(' ')
    const text = `${m.content ?? ''} ${toolText}`.slice(0, 500)
    if (text.trim()) {
      chunks.push(text)
      total += text.length
    }
  }
  return chunks.join(' ').slice(0, 8000)
}

/** Event the command palette / sidebar dispatch to focus the Dashboard search. */
export const SESSION_SEARCH_EVENT = 'codexa:focus-session-search'

export interface SessionSearchEventDetail {
  /** Optional query to put in the search box before focusing it. */
  query?: string
}

export function focusSessionSearch(query?: string): void {
  window.dispatchEvent(
    new CustomEvent<SessionSearchEventDetail>(SESSION_SEARCH_EVENT, { detail: { query } })
  )
}
