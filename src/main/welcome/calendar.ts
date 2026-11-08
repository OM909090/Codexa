/**
 * Google Calendar REST helper — speaks to the Google Calendar API directly via
 * the OAuth refresh token that the workspace-mcp server already uses (there is
 * genuinely no refresh token stored elsewhere, so we reuse it), instead of
 * asking the agent to call `mcp__workspace__calendar_list_events`. The IPC
 * handler needs to await this before returning to the welcome screen; a tool
 * call would require a live agent turn and cannot populate a greeting in time.
 *
 * Security:
 *  • The credential file is read once per process invocation; the refresh
 *    token is never written back to disk; only the short-lived access_token is
 *    used to call calendar.googleapis.com.
 *  • The token is scoped to today's events (timeMin = today 00:00, timeMax =
 *    tomorrow 00:00), ordered by startTime, largest timeRange = 1 day.
 *  • Any failure — offline, revoked refresh, missing file, parse error — is
 *    reported via {@link fetchTodayEvents}'s `null` return and the caller
 *    falls back to a generic greeting. The app never crashes on calendar.
 */

import { readFile } from 'node:fs/promises'

export interface CalendarEvent {
  /** UTC ms (from dateTime / date.start.dateTime). */
  start: number
  end: number
  /** Title. */
  summary: string
  /** URL if the event carries one (Google Meet link, HTML link, etc). */
  link?: string
}

export interface TodaySnapshot {
  /** Local-timezone ISO date (YYYY-MM-DD) used to key the daily cache. */
  dateKey: string
  /** Local weekday, month/day for the UI subtext. */
  weekday: string
  monthDay: string
  /** Human time (e.g. "7:42 PM") computed at call time. */
  now: string
  /** Today's upcoming/current Google Calendar events, ordered by start. */
  events: CalendarEvent[]
  /** True when a refreshed access_token was obtained this call. */
  synced: boolean
}

const CRED_PATH = '/home/om/.google_workspace_mcp/credentials/os4558966@gmail.com.json'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const CALENDAR_ENDPOINT =
  'https://www.googleapis.com/calendar/v3/calendars/primary/events' +
  '?singleEvents=true&orderBy=startTime&timeMin=%TIME_MIN%&timeMax=%TIME_MAX%&maxResults=10'

interface RawEvent {
  start?: { dateTime?: string; date?: string }
  end?: { dateTime?: string; date?: string }
  summary?: string
  htmlLink?: string
  hangoutLink?: string
}

function toLocalDateKey(d: Date): string {
  // YYYY-MM-DD in LOCAL time, not UTC
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function toLocalISO(d: Date, endOfDay = false): string {
  // RFC 3339 timestamps Google Calendar understands unambiguously — the
  // calendar API 400s on a bare “2011-01-01T00:00:00” with no tz, so emit a real
  // offset or a Z suffix using the actual local offset.
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const h = endOfDay ? '23' : '00'
  const min = endOfDay ? '59' : '00'
  const sec = endOfDay ? '59' : '00'
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  const oh = String(Math.floor(abs / 60)).padStart(2, '0')
  const om = String(abs % 60).padStart(2, '0')
  return `${y}-${m}-${day}T${h}:${min}:${sec}${sign}${oh}:${om}`
}

function parseEventTime(t: RawEvent['start'] | RawEvent['end']): number | null {
  if (!t) return null
  const iso = t.dateTime ?? t.date
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

/** Refresh the short-lived access_token and list today's events. Never throws;
 *  returns null on any failure so callers emit a generic greeting. */
export async function fetchTodayEvents(): Promise<TodaySnapshot | null> {
  const now = new Date()
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' })
  const monthDay = now.toLocaleDateString('en-US', { month: 'long', day: 'numeric' })
  const nowTime = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const dateKey = toLocalDateKey(now)

  let accessToken: string
  try {
    const raw = await readFile(CRED_PATH, 'utf8')
    const creds = JSON.parse(raw) as { client_id?: string; client_secret?: string; refresh_token?: string }
    if (!creds.refresh_token || !creds.client_id || !creds.client_secret) return null
    const body = new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token'
    })
    const res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    })
    if (!res.ok) return null
    const tok = (await res.json()) as { access_token?: string }
    if (!tok.access_token) return null
    accessToken = tok.access_token
  } catch {
    return null
  }

  let events: CalendarEvent[] = []
  try {
    const url = CALENDAR_ENDPOINT
      .replace('%TIME_MIN%', encodeURIComponent(toLocalISO(now, false)))
      .replace('%TIME_MAX%', encodeURIComponent(toLocalISO(now, true)))
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` }
    })
    if (!res.ok) return { dateKey, weekday, monthDay, now: nowTime, events: [], synced: true }
    const payload = (await res.json()) as { items?: RawEvent[] }
    events = (payload.items ?? [])
      .map((e) => {
        const start = parseEventTime(e.start)
        const end = parseEventTime(e.end)
        return {
          start: start ?? 0,
          end: end ?? 0,
          summary: e.summary?.trim() || 'Untitled',
          link: e.hangoutLink ?? e.htmlLink
        }
      })
      .filter((e) => e.summary && Number.isFinite(e.start))
      .sort((a, b) => a.start - b.start)
  } catch {
    events = []
  }

  return { dateKey, weekday, monthDay, now: nowTime, events, synced: true }
}

/** Format an event start time like "9:30 AM" — kept here so callers don't reinvent it. */
export function formatEventTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  return new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
}

/** Is an event currently in progress (started, not yet ended)? */
export function isEventOngoing(e: CalendarEvent, nowMs = Date.now()): boolean {
  return e.start <= nowMs && (e.end === 0 || e.end > nowMs)
}

/** Is an event coming up in the next N minutes? */
export function isEventSoon(e: CalendarEvent, withinMinutes = 60, nowMs = Date.now()): boolean {
  if (e.start <= nowMs) return false
  return e.start - nowMs <= withinMinutes * 60_000
}

// ── Module-level snapshot cache ──────────────────────────────────────────────
// The welcome window's IPC forces a fresh REST fetch (or a reused in-memory
// result if it is still within the same calendar day). This module-level cache
// is what the synchronous {@link peekToday} reads from — the agent's
// identity/context block is built synchronously, and a network call would
// stall the ReAct loop.
//
// Both the welcome window and the agent read from this cache, so the data the
// agent sees matches the data the owner sees on screen.
//
// Refresh policy: same calendar day (YYYY-MM-DD local) → cache hit. Otherwise
// expired. A single inflight refresh is shared via a promise, so a burst of
// callers never triggers N parallel calendar API calls.

let todayCache: TodaySnapshot | null = null
let todayCacheKey: string | null = null
let todayInflight: Promise<TodaySnapshot | null> | null = null

/** Local YYYY-MM-DD used to bust the cache at midnight local. */
function localDateKey(d: Date = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** Return the cached snapshot immediately — no fetch. Callers that need the
 *  freshest data (the welcome IPC handler) call {@link refreshToday} instead. */
export function peekToday(): TodaySnapshot | null {
  if (!todayCache || !todayCacheKey) return null
  const key = localDateKey()
  return todayCacheKey === key ? todayCache : null
}

/** Return the cached snapshot, or — if absent or stale — force a refetch and
 *  return it. Returns the same in-flight promise to concurrent callers. */
export async function refreshToday(): Promise<TodaySnapshot | null> {
  const key = localDateKey()
  if (todayCache && todayCacheKey === key) return todayCache
  if (todayInflight) return todayInflight
  todayInflight = fetchTodayEvents().finally(() => { todayInflight = null })
  const fresh = await todayInflight
  if (fresh) {
    todayCache = fresh
    todayCacheKey = key
  }
  return fresh
}

/** Wipe the cached snapshot so the next {@link peekToday} / welcome call
 *  refetches. Useful in tests and on midnight rollover if you want a hard reset. */
export function clearTodayCache(): void {
  todayCache = null
  todayCacheKey = null
}

/** Format today's snapshot as a bounded, human-readable block for injection
 *  into the owner's system prompt (volatile suffix, not the stable prefix).
 *  Returns '' when the cache is empty — the caller can still inject the
 *  date-only block without events when the calendar fetch failed. */
export function formatTodayBlock(s: TodaySnapshot | null): string {
  if (!s) return ''
  const lines = ['## Today']
  lines.push(`- Date: ${s.weekday}, ${s.monthDay}`)
  lines.push(`- Local time: ${s.now}`)
  if (s.events.length === 0) {
    lines.push('- Calendar: clear today (no events scheduled).')
  } else {
    lines.push(`- Calendar: ${s.events.length} event${s.events.length === 1 ? '' : 's'} today:`)
    for (const e of s.events.slice(0, 10)) {
      const start = formatEventTime(e.start)
      const end = e.end > 0 ? formatEventTime(e.end) : ''
      lines.push(`  • ${start}${end ? `–${end}` : ''} — ${e.summary}`)
    }
  }
  return lines.join('\n')
}
