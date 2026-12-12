import { createLogger } from '@shared/logger'
import type { ClawSkill, ClawSkillPage } from '@shared/ipc'
import { safeFetch } from '../security/SafeFetch'
import { swallow } from '@shared/swallow'

const log = createLogger('clawhub')

/** ClawHub public API base (clawhub.ai). Read endpoints need no auth. */
const BASE = 'https://clawhub.ai/api/v1'
/** Cache TTL for browse/search pages — ClawHub asks third parties to cache. */
const CACHE_TTL_MS = 60_000
/** Hard cap on cached pages. The cache is keyed by query|sort|cursor, so many
 *  distinct searches would otherwise grow it without bound. */
const MAX_CACHE_ENTRIES = 128
const UA = 'Codexa/1.0 (+marketplace)'

/**
 * Document filenames tried in order when downloading a skill. The path used to be
 * hardcoded to `SKILL.md`, which meant a repo naming it differently simply could
 * not be installed.
 */
const SKILL_FILE_CANDIDATES: readonly string[] = ['SKILL.md', 'skill.md', 'Skill.md']

/**
 * Percent-encode a scoped skill slug WITHOUT destroying the path separator.
 *
 * `encodeURIComponent('acme/my-skill')` yields `acme%2Fmy-skill`, which does not
 * address the same resource — the single most likely cause of the install
 * failures. Encoding per segment keeps `/` structural while still escaping any
 * unsafe characters inside a segment. Empty segments are dropped so a stray
 * leading/double slash can't produce a malformed path.
 */
export function encodeSlugPath(slug: string): string {
  return (slug ?? '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

interface CacheEntry {
  at: number
  page: ClawSkillPage
}

/**
 * Thin client for the ClawHub public catalog (docs.openclaw.ai/clawhub/http-api).
 * Browses/searches skills and downloads a skill's `SKILL.md`. Read-only, no auth,
 * short-cached, and it honors `Retry-After` on 429 (returning a friendly error
 * the UI shows instead of throwing). This is a fixed, trusted host called from
 * the main process, so it bypasses the agent SSRF firewall by design.
 */
export class ClawHubClient {
  private readonly cache = new Map<string, CacheEntry>()

  /** Browse (empty query) or search ClawHub skills. */
  async browse(query: string, sort = 'recommended', cursor?: string): Promise<ClawSkillPage> {
    const q = query.trim()
    const key = `${q}|${sort}|${cursor ?? ''}`
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.page

    try {
      const page = q ? await this.search(q) : await this.list(sort, cursor)
      this.cache.set(key, { at: Date.now(), page })
      this.evictStale()
      return page
    } catch (err) {
      log.warn('clawhub browse failed', err)
      return { items: [], error: friendlyError(err) }
    }
  }

  /**
   * Download a skill's SKILL.md text (the playbook body we inject as a skill).
   *
   * Two install-blocking bugs are fixed here:
   *
   *  1. SLUG ENCODING. This used `encodeURIComponent(slug)`, which percent-encodes
   *     the path separator — so an owner-scoped slug `acme/my-skill` became
   *     `acme%2Fmy-skill` and 404'd. ClawHub slugs are legitimately scoped (the
   *     record id builder explicitly permits `/`), so each SEGMENT is encoded
   *     independently and the separator is preserved. See {@link encodeSlugPath}.
   *  2. NO FILENAME FALLBACK. The path was hardcoded to `SKILL.md`; a repo using
   *     `skill.md` had no route at all. Candidates are now tried in order.
   */
  async fetchSkillMarkdown(slug: string): Promise<{ content: string; displayName?: string; summary?: string }> {
    const encoded = encodeSlugPath(slug)
    // Detail is best-effort metadata; only the FILE fetch can fail the install.
    // null is a legitimate VALUE here ("no detail available"), not a discarded
    // error — but WHY it is null is now traceable instead of being
    // indistinguishable from a skill that genuinely has no metadata.
    const detailPromise = this.getJson(`${BASE}/skills/${encoded}`).catch((err) => {
      swallow(err, 'marketplace.skill_detail_unavailable', { slug })
      return null
    })
    const file = await this.fetchSkillFile(encoded)
    const detail = await detailPromise
    const skill = (detail as { skill?: { displayName?: string; summary?: string } } | null)?.skill
    return { content: file, displayName: skill?.displayName, summary: skill?.summary }
  }

  /**
   * Fetch the skill document, trying each known filename in turn. A 404 on one
   * candidate falls through to the next; any other failure (auth, rate limit,
   * network) propagates immediately so it is not misreported as "not found".
   */
  private async fetchSkillFile(encodedSlug: string): Promise<string> {
    let lastNotFound: Error | null = null
    for (const path of SKILL_FILE_CANDIDATES) {
      try {
        const text = await this.getText(`${BASE}/skills/${encodedSlug}/file?path=${encodeURIComponent(path)}&tag=latest`)
        if (text.trim()) return text
        lastNotFound = new Error(`ClawHub returned an empty ${path}`)
      } catch (err) {
        if (err instanceof NotFound) {
          lastNotFound = err
          continue
        }
        throw err
      }
    }
    throw lastNotFound ?? new Error('ClawHub: no skill document found')
  }

  // ── internals ───────────────────────────────────────────────────────────────
  /** Drop expired entries, then evict oldest-first until under the size cap.
   *  Bounds the cache regardless of how many distinct queries are issued. */
  private evictStale(): void {
    const now = Date.now()
    for (const [k, entry] of this.cache) {
      if (now - entry.at >= CACHE_TTL_MS) this.cache.delete(k)
    }
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  private async list(sort: string, cursor?: string): Promise<ClawSkillPage> {
    const params = new URLSearchParams({ limit: '40', sort: safeSort(sort), nonSuspiciousOnly: 'true' })
    if (cursor) params.set('cursor', cursor)
    const data = (await this.getJson(`${BASE}/skills?${params}`)) as {
      items?: unknown[]
      nextCursor?: string | null
    }
    const items = Array.isArray(data.items) ? data.items.map(toSkillFromList).filter(nonNull) : []
    return { items, ...(data.nextCursor ? { nextCursor: data.nextCursor } : {}) }
  }

  private async search(q: string): Promise<ClawSkillPage> {
    const params = new URLSearchParams({ q, limit: '40', nonSuspiciousOnly: 'true' })
    const data = (await this.getJson(`${BASE}/search?${params}`)) as { results?: unknown[] }
    const items = Array.isArray(data.results) ? data.results.map(toSkillFromSearch).filter(nonNull) : []
    return { items }
  }

  private async getJson(url: string): Promise<unknown> {
    const res = await this.fetchWithTimeout(url, { headers: { accept: 'application/json', 'user-agent': UA } })
    this.assertOk(res)
    return res.json()
  }

  private async getText(url: string): Promise<string> {
    // An `accept` header was missing here, so a content-negotiating origin could
    // answer this request differently from the JSON ones.
    const res = await this.fetchWithTimeout(url, {
      headers: { accept: 'text/markdown, text/plain, */*', 'user-agent': UA }
    })
    this.assertOk(res)
    return res.text()
  }

  /** Classify a non-OK response so callers can branch on the KIND of failure
   *  (a missing document is retryable against another filename; a rate limit or
   *  auth error is not). */
  private assertOk(res: Response): void {
    if (res.status === 429) throw new RateLimited(res.headers.get('retry-after'))
    if (res.status === 404) throw new NotFound(res.url)
    if (!res.ok) throw new Error(`ClawHub responded ${res.status}`)
  }

  /**
   * Max bytes accepted from any ClawHub response.
   *
   * There was NO cap. A `SKILL.md` is a few kilobytes of prose; nothing stopped a
   * compromised or misbehaving origin from answering with 100 MB, which is then
   * held in memory, written to disk and indexed into the database. A ceiling well
   * above any legitimate document turns that from a resource exhaustion into a
   * clear error.
   */
  private static readonly MAX_BODY_BYTES = 256 * 1024

  /**
   * Fetch with a timeout AND a byte cap, using the SSRF-hardened transport.
   *
   * This used a bare `fetch`, which is the one request path in the app outside the
   * firewall: no DNS-resolving private-address check, no socket pinning, no
   * per-redirect validation, and no size limit. `safeFetch` provides all four; the
   * only reason the bare call survived was that this client predates it.
   */
  private async fetchWithTimeout(url: string, init: RequestInit, ms = 12_000): Promise<Response> {
    const headers = (init.headers ?? {}) as Record<string, string>
    const r = await safeFetch(url, {
      method: typeof init.method === 'string' ? init.method : 'GET',
      headers,
      timeoutMs: ms,
      maxBytes: ClawHubClient.MAX_BODY_BYTES
    })
    if (r.truncated) {
      throw new Error(
        `ClawHub response exceeded ${Math.floor(ClawHubClient.MAX_BODY_BYTES / 1024)} KiB — refusing to import an oversized document.`
      )
    }
    // Adapt to the `Response`-shaped surface the callers already use, so the
    // classification in `assertOk` and the `.json()`/`.text()` call sites are
    // unchanged. `safeFetch` has already read and bounded the body.
    return {
      status: r.status,
      ok: r.status >= 200 && r.status < 300,
      url: r.finalUrl || url,
      headers: new Headers({ 'content-type': r.contentType }),
      json: async () => parseClawHubJson(r.body, r.status, r.contentType),
      text: async () => r.body
    } as unknown as Response
  }
}

/** Parse a ClawHub JSON response body with status/content-type context on malformed/HTML replies. */
export function parseClawHubJson(body: string, status: number, contentType: string): unknown {
  try {
    return JSON.parse(body) as unknown
  } catch (err) {
    const snippet = body.slice(0, 120).replace(/\s+/g, ' ').trim()
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(
      `ClawHub returned malformed JSON (HTTP ${status}, content-type: ${contentType || 'unknown'}): ${reason}${snippet ? ` — "${snippet}"` : ''}`
    )
  }
}

class RateLimited extends Error {
  constructor(retryAfter: string | null) {
    super(`ClawHub is rate-limiting requests${retryAfter ? ` — retry in ${retryAfter}s` : ''}.`)
  }
}

/** A 404. Distinct from a transport failure so the caller can try the next
 *  candidate filename instead of aborting the whole install. */
export class NotFound extends Error {
  constructor(url: string) {
    super(`ClawHub could not find ${url}`)
  }
}

/**
 * Render an error for a HUMAN. Used by both the browse banner and — now — the
 * install path, which previously swallowed the real cause behind a generic
 * "Failed to install skill" toast, leaving no way to tell a 404 from a rate
 * limit from being offline.
 */
export function friendlyError(err: unknown): string {
  if (err instanceof RateLimited) return err.message
  if (err instanceof NotFound) return 'That skill has no SKILL.md on ClawHub (or the slug is wrong).'
  const msg = err instanceof Error ? err.message : String(err)
  if (/abort|timeout/i.test(msg)) return 'ClawHub took too long to respond — check your connection.'
  if (/^ClawHub responded \d+/.test(msg)) return msg
  if (/empty SKILL\.md|no skill document/i.test(msg)) return 'That skill’s document is empty on ClawHub.'
  return "Couldn't reach ClawHub — check your connection."
}

function safeSort(sort: string): string {
  const allowed = new Set(['recommended', 'updated', 'newest', 'downloads', 'stars', 'trending'])
  return allowed.has(sort) ? sort : 'recommended'
}

function nonNull(s: ClawSkill | null): s is ClawSkill {
  return s !== null
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function toSkillFromList(raw: any): ClawSkill | null {
  if (!raw || typeof raw.slug !== 'string') return null
  const stats = raw.stats ?? {}
  return {
    slug: raw.slug,
    displayName: str(raw.displayName) || raw.slug,
    summary: str(raw.summary),
    version: str(raw.latestVersion?.version) || str(raw.tags?.latest) || undefined,
    updatedAt: num(raw.updatedAt),
    topics: Array.isArray(raw.topics) ? raw.topics.filter((t: unknown) => typeof t === 'string') : undefined,
    stars: num(stats.stars),
    downloads: num(stats.downloads)
  }
}

function toSkillFromSearch(raw: any): ClawSkill | null {
  if (!raw || typeof raw.slug !== 'string') return null
  return {
    slug: raw.slug,
    displayName: str(raw.displayName) || raw.slug,
    summary: str(raw.summary),
    author: str(raw.ownerHandle) || str(raw.owner?.handle) || undefined,
    version: str(raw.version) || undefined,
    updatedAt: num(raw.updatedAt)
  }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}
function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}
