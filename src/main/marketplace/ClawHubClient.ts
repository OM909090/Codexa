import { createLogger } from '@shared/logger'
import type { ClawSkill, ClawSkillPage } from '@shared/ipc'

const log = createLogger('clawhub')

/** ClawHub public API base (clawhub.ai). Read endpoints need no auth. */
const BASE = 'https://clawhub.ai/api/v1'
/** Cache TTL for browse/search pages — ClawHub asks third parties to cache. */
const CACHE_TTL_MS = 60_000
/** Hard cap on cached pages. The cache is keyed by query|sort|cursor, so many
 *  distinct searches would otherwise grow it without bound. */
const MAX_CACHE_ENTRIES = 128
const UA = 'Codexa/1.0 (+marketplace)'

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

  /** Download a skill's SKILL.md text (the playbook body we inject as a skill). */
  async fetchSkillMarkdown(slug: string): Promise<{ content: string; displayName?: string; summary?: string }> {
    // Grab detail (for name/summary) + the SKILL.md file in parallel.
    const [detail, file] = await Promise.all([
      this.getJson(`${BASE}/skills/${encodeURIComponent(slug)}`).catch(() => null),
      this.getText(`${BASE}/skills/${encodeURIComponent(slug)}/file?path=SKILL.md&tag=latest`)
    ])
    const skill = (detail as { skill?: { displayName?: string; summary?: string } } | null)?.skill
    return { content: file, displayName: skill?.displayName, summary: skill?.summary }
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
    if (res.status === 429) throw new RateLimited(res.headers.get('retry-after'))
    if (!res.ok) throw new Error(`ClawHub ${res.status}`)
    return res.json()
  }

  private async getText(url: string): Promise<string> {
    const res = await this.fetchWithTimeout(url, { headers: { 'user-agent': UA } })
    if (res.status === 429) throw new RateLimited(res.headers.get('retry-after'))
    if (!res.ok) throw new Error(`ClawHub ${res.status}`)
    return res.text()
  }

  private async fetchWithTimeout(url: string, init: RequestInit, ms = 12_000): Promise<Response> {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), ms)
    try {
      return await fetch(url, { ...init, signal: ctrl.signal })
    } finally {
      clearTimeout(timer)
    }
  }
}

class RateLimited extends Error {
  constructor(retryAfter: string | null) {
    super(`ClawHub is rate-limiting requests${retryAfter ? ` — retry in ${retryAfter}s` : ''}.`)
  }
}

function friendlyError(err: unknown): string {
  if (err instanceof RateLimited) return err.message
  const msg = err instanceof Error ? err.message : String(err)
  if (/abort|timeout/i.test(msg)) return 'ClawHub took too long to respond — check your connection.'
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
