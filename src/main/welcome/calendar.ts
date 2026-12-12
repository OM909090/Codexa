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

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createLogger } from '@shared/logger'
import { dataDir } from '../core/paths'

const log = createLogger('welcome:calendar')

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
  /** True only when both token refresh and the Calendar API call succeeded. */
  synced: boolean
}

export interface CalendarOAuthCredentials {
  client_id: string
  client_secret: string
  refresh_token: string
}

export interface CalendarSafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface FetchTodayEventsOptions {
  /** Override path for the safeStorage-sealed credential file. */
  sealedCredPath?: string
  /** Optional legacy plaintext OAuth JSON path to migrate into sealed storage. */
  legacyCredPath?: string
  /** Per-request timeout in ms (defaults to {@link CALENDAR_FETCH_TIMEOUT_MS}). */
  timeoutMs?: number
}

/** Timeout applied to both OAuth token refresh and Google Calendar API fetches. */
export const CALENDAR_FETCH_TIMEOUT_MS = 10_000

const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const CALENDAR_ENDPOINT =
  'https://www.googleapis.com/calendar/v3/calendars/primary/events' +
  '?singleEvents=true&orderBy=startTime&timeMin=%TIME_MIN%&timeMax=%TIME_MAX%&maxResults=10'

const nodeRequire = createRequire(__filename)
let testSafeStorage: CalendarSafeStorageLike | null | undefined

/** Test seam for injecting a mock Electron `safeStorage` outside Electron. */
export function __setCalendarSafeStorageForTests(impl: CalendarSafeStorageLike | null | undefined): void {
  testSafeStorage = impl
}

function getSafeStorage(): CalendarSafeStorageLike | null {
  if (testSafeStorage !== undefined) return testSafeStorage
  try {
    const electron = nodeRequire('electron') as { safeStorage?: CalendarSafeStorageLike }
    return electron?.safeStorage ?? null
  } catch (err) {
    log.debug('electron safeStorage unavailable in this runtime:', (err as Error).message)
    return null
  }
}

export function defaultSealedCalendarCredPath(): string {
  return join(dataDir(), 'calendar-oauth.sealed.json')
}

function parseCredObject(raw: unknown): CalendarOAuthCredentials | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const client_id = typeof rec.client_id === 'string' ? rec.client_id.trim() : ''
  const client_secret = typeof rec.client_secret === 'string' ? rec.client_secret.trim() : ''
  const refresh_token = typeof rec.refresh_token === 'string' ? rec.refresh_token.trim() : ''
  if (!client_id || !client_secret || !refresh_token) return null
  return { client_id, client_secret, refresh_token }
}

/**
 * Encrypt and atomically persist Google Calendar OAuth credentials using the OS
 * keychain (`safeStorage`). Throws if OS keychain encryption is unavailable so
 * secrets are never silently written in plaintext.
 */
export async function sealCalendarCredentials(
  creds: CalendarOAuthCredentials,
  sealedPath: string = defaultSealedCalendarCredPath()
): Promise<void> {
  const valid = parseCredObject(creds)
  if (!valid) throw new Error('Invalid Google Calendar OAuth credentials')
  const ss = getSafeStorage()
  if (!ss || !ss.isEncryptionAvailable()) {
    throw new Error('OS keychain safeStorage is unavailable; refusing to persist plaintext OAuth credentials')
  }
  const encrypted = ss.encryptString(JSON.stringify(valid))
  const envelope = JSON.stringify({
    version: 1,
    enc: 'safeStorage',
    payload: encrypted.toString('base64')
  })
  const dir = dirname(sealedPath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${sealedPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, envelope, { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, sealedPath)
  } catch (err) {
    await rm(tmp, { force: true }).catch((rmErr) =>
      log.debug('failed to remove temp calendar credentials file:', (rmErr as Error).message)
    )
    throw err
  }
}

/**
 * Load Google Calendar OAuth credentials from the OS keychain-sealed store.
 * If not yet sealed and an explicit legacy credential path is configured
 * (`opts.legacyCredPath` or `CODEXA_CALENDAR_CRED_PATH`), reads it once and
 * migrates it into the encrypted store when `safeStorage` is available.
 */
export async function loadCalendarCredentials(
  opts?: Pick<FetchTodayEventsOptions, 'sealedCredPath' | 'legacyCredPath'>
): Promise<CalendarOAuthCredentials | null> {
  const sealedPath = opts?.sealedCredPath ?? defaultSealedCalendarCredPath()
  const ss = getSafeStorage()

  // 1. Prefer keychain-sealed credentials.
  try {
    const raw = await readFile(sealedPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const env = parsed as Record<string, unknown>
      if (env.enc === 'safeStorage' && typeof env.payload === 'string' && ss?.isEncryptionAvailable()) {
        const plain = ss.decryptString(Buffer.from(env.payload, 'base64'))
        const creds = parseCredObject(JSON.parse(plain))
        if (creds) return creds
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log.warn('failed to read/unseal calendar credentials:', (err as Error).message)
    }
  }

  // 2. Optional migration from an explicitly configured legacy credential file.
  const legacyPath = (opts?.legacyCredPath ?? process.env.CODEXA_CALENDAR_CRED_PATH ?? '').trim()
  if (!legacyPath) return null
  try {
    const raw = await readFile(legacyPath, 'utf8')
    const creds = parseCredObject(JSON.parse(raw))
    if (!creds) return null
    if (ss?.isEncryptionAvailable()) {
      try {
        await sealCalendarCredentials(creds, sealedPath)
      } catch (sealErr) {
        log.warn('could not seal migrated calendar credentials:', (sealErr as Error).message)
      }
    }
    return creds
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      log.warn('failed to read legacy calendar credentials:', (err as Error).message)
    }
    return null
  }
}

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

/** Validate an external calendar/meeting link — only https: URLs are allowed. */
export function sanitizeCalendarLink(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.toString() : undefined
  } catch (err) {
    void err
    return undefined
  }
}

/** Refresh the short-lived access_token and list today's events. Never throws;
 *  returns null when credentials/token refresh fail, or `synced: false` if the
 *  Calendar API request fails so callers never report a false sync. */
export async function fetchTodayEvents(opts?: FetchTodayEventsOptions): Promise<TodaySnapshot | null> {
  const now = new Date()
  const weekday = now.toLocaleDateString(undefined, { weekday: 'long' })
  const monthDay = now.toLocaleDateString(undefined, { month: 'long', day: 'numeric' })
  const nowTime = now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const dateKey = toLocalDateKey(now)
  const timeoutMs = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : CALENDAR_FETCH_TIMEOUT_MS

  let accessToken: string
  try {
    const creds = await loadCalendarCredentials(opts)
    if (!creds) return null
    const body = new URLSearchParams({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
      grant_type: 'refresh_token'
    })
    const res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) {
      log.warn(`calendar OAuth token refresh failed: HTTP ${res.status}`)
      return null
    }
    const tok = (await res.json()) as { access_token?: string }
    if (!tok.access_token) return null
    accessToken = tok.access_token
  } catch (err) {
    log.warn('calendar OAuth token refresh error:', (err as Error).message)
    return null
  }

  let events: CalendarEvent[] = []
  try {
    const url = CALENDAR_ENDPOINT
      .replace('%TIME_MIN%', encodeURIComponent(toLocalISO(now, false)))
      .replace('%TIME_MAX%', encodeURIComponent(toLocalISO(now, true)))
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) {
      log.warn(`calendar events fetch failed: HTTP ${res.status}`)
      return { dateKey, weekday, monthDay, now: nowTime, events: [], synced: false }
    }
    const payload = (await res.json()) as { items?: RawEvent[] }
    events = (payload.items ?? [])
      .map((e) => {
        const start = parseEventTime(e.start)
        const end = parseEventTime(e.end)
        return {
          start: start ?? 0,
          end: end ?? 0,
          summary: e.summary?.trim() || 'Untitled',
          link: sanitizeCalendarLink(e.hangoutLink) ?? sanitizeCalendarLink(e.htmlLink)
        }
      })
      .filter((e) => e.summary && Number.isFinite(e.start))
      .sort((a, b) => a.start - b.start)
  } catch (err) {
    log.warn('calendar events fetch error:', (err as Error).message)
    return { dateKey, weekday, monthDay, now: nowTime, events: [], synced: false }
  }

  return { dateKey, weekday, monthDay, now: nowTime, events, synced: true }
}

/** Format an event start time like "9:30 AM" — kept here so callers don't reinvent it. */
export function formatEventTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

/** Is an event currently in progress (started, not yet ended)? Missing end times default to 1 hour. */
export function isEventOngoing(e: CalendarEvent, nowMs = Date.now()): boolean {
  if (!Number.isFinite(e.start) || e.start <= 0) return false
  const effectiveEnd = e.end > e.start ? e.end : e.start + 60 * 60_000
  return e.start <= nowMs && effectiveEnd > nowMs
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
  if (fresh && fresh.synced) {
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
