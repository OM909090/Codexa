/**
 * Shared slash-command skill & category-deck utilities.
 *
 * Used by BOTH:
 *   • Renderer (`Composer` + `SkillSlashMenu`) — detects `/…` at the caret,
 *     builds the scrollable list of skill categories (decks) + individual skills,
 *     filters as the user types, and inserts the chosen `/token`.
 *   • Main process (`skillIndex` + `MarketplaceService`) — parses explicit
 *     `/skill` and `/category` references out of a user's prompt so the agent
 *     immediately understands which skill or skill deck the user wants loaded.
 *
 * Pure and dependency-free so both sides stay 100% in sync and every rule is
 * directly unit-testable.
 */

/** Minimal skill metadata needed to build slash suggestions or resolve mentions. */
export interface SlashSkillRecord {
  id: string
  name: string
  summary: string
  category: string
  topics?: readonly string[]
}

/** A skill category ("deck") offered as `/category-slug` in the slash picker. */
export interface SlashCategoryItem {
  kind: 'category'
  /** Canonical slash token without leading `/` (e.g. `social-media`). */
  slug: string
  /** Human display name of the category (e.g. `Social Media`). */
  category: string
  /** Number of enabled skills in this category. */
  count: number
  /** Member skill names (sorted), used for preview & search matching. */
  skillNames: string[]
}

/** An individual skill offered as `/skill-slug` in the slash picker. */
export interface SlashSkillItem {
  kind: 'skill'
  id: string
  /** Canonical slash token without leading `/` (e.g. `linkedin-post-writer`). */
  slug: string
  /** Exact skill name (matches `load_skill(name)`). */
  name: string
  /** Parent category label. */
  category: string
  /** One-line summary. */
  summary: string
  topics: string[]
}

export type SlashSuggestionItem = SlashCategoryItem | SlashSkillItem

export type SlashFilterMode = 'all' | 'categories' | 'skills'

/** The active `/fragment` currently being typed immediately before the caret. */
export interface SlashQueryMatch {
  /** Characters typed after `/` (never includes `/` or whitespace). */
  fragment: string
  /** Start index of the `/` character in the input string. */
  start: number
  /** Caret end index in the input string. */
  end: number
}

/** Catalog grouped into category decks + individual skills. */
export interface SlashCatalog {
  categories: SlashCategoryItem[]
  skills: SlashSkillItem[]
}

/** Explicit slash references resolved against an installed skill library. */
export interface SlashResolvedRefs<T extends { name: string; category: string }> {
  explicitSkills: Array<{ token: string; skill: T }>
  explicitCategories: Array<{ token: string; category: string; skills: T[] }>
}

/**
 * Convert a skill or category label into a clean, single-token slash slug
 * without spaces (e.g. `"Social Media"` → `"social-media"`, `"my_cat"` → `"my_cat"`).
 *
 * Preserves underscores so user-created `category_name` labels look natural
 * when inserted as `/category_name`, while still collapsing spaces and unsafe
 * punctuation to hyphens.
 */
export function toSlashSlug(raw: string): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .replace(/-{2,}/g, '-')
  return cleaned || 'skill'
}

/**
 * Separator-insensitive canonical key for matching user-typed `/tokens`
 * against skill names and category names.
 *
 * Treats spaces, hyphens (`-`), and underscores (`_`) as equivalent so
 * `/social_media`, `/social-media`, and `"Social Media"` all match identically.
 */
export function normalizeSlashKey(raw: string): string {
  return (raw ?? '')
    .trim()
    .replace(/^\/+/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Detect an active `/…` skill/category query immediately before `caret`.
 *
 * Only triggers when `/` is at the start of the text or preceded by whitespace
 * or an opening bracket (`(`, `[`, `{`), and the fragment contains no whitespace
 * or additional `/` — so URLs (`https://foo`) and file paths (`src/main/app`)
 * never falsely open the skill menu.
 */
export function detectSlashQuery(text: string, caret: number): SlashQueryMatch | null {
  const src = typeof text === 'string' ? text : ''
  const pos = Math.max(0, Math.min(src.length, Math.floor(caret)))
  const upto = src.slice(0, pos)
  const m = /(?:^|[\s(\[{])\/([^\s/]*)$/.exec(upto)
  if (!m) return null
  const fragment = m[1] ?? ''
  const start = pos - fragment.length - 1
  return { fragment, start, end: pos }
}

/**
 * Replace the active `/fragment` with `/<slug> ` (without adding a double space
 * if whitespace already follows the caret) and return the updated text + caret.
 */
export function applySlashSelection(
  text: string,
  match: SlashQueryMatch,
  slug: string
): { nextText: string; nextCaret: number } {
  const safeSlug = toSlashSlug(slug)
  const before = text.slice(0, match.start)
  const after = text.slice(match.end)
  const needsSpace = after.length === 0 || !/^\s/.test(after)
  const inserted = `/${safeSlug}${needsSpace ? ' ' : ''}`
  const nextText = `${before}${inserted}${after}`
  const nextCaret = before.length + inserted.length
  return { nextText, nextCaret }
}

/**
 * Extract all explicit single-segment `/token` mentions from a user prompt.
 *
 * Rules:
 *   • Must be at start of string or preceded by whitespace / opening bracket.
 *   • Must NOT be followed by another `/` (ignores filesystem paths like `/usr/bin`
 *     or `/etc/hosts` and URLs like `https://example.com`).
 *   • Trailing punctuation (`,`, `.`, `:`, `;`, `!`, `?`, `)`, `]`, `}`) is stripped.
 *   • Deduplicated by normalized key, preserving first-seen order.
 */
export function extractSlashMentions(prompt: string): string[] {
  const src = typeof prompt === 'string' ? prompt : ''
  if (!src.includes('/')) return []
  const re = /(?:^|[\s(\[{])\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?=$|[\s,.:;!?)\]}])/g
  const out: string[] = []
  const seen = new Set<string>()
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    const raw = (m[1] ?? '').replace(/[.,:;!?]+$/, '')
    const key = normalizeSlashKey(raw)
    if (!raw || !key || seen.has(key)) continue
    seen.add(key)
    out.push(raw)
  }
  return out
}

/**
 * Build a deterministic slash catalog (category decks + individual skills)
 * from a list of enabled skills visible to the current workspace.
 */
export function buildSlashCatalog(records: readonly SlashSkillRecord[]): SlashCatalog {
  const byCategory = new Map<string, SlashSkillRecord[]>()
  for (const r of records) {
    const cat = (r.category ?? '').trim() || 'Uncategorized'
    const bucket = byCategory.get(cat)
    if (bucket) bucket.push(r)
    else byCategory.set(cat, [r])
  }

  const categories: SlashCategoryItem[] = [...byCategory.entries()]
    .map(([category, members]) => ({
      kind: 'category' as const,
      slug: toSlashSlug(category),
      category,
      count: members.length,
      skillNames: members.map((m) => m.name).sort((a, b) => a.localeCompare(b))
    }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))

  const skills: SlashSkillItem[] = [...records]
    .map((r) => ({
      kind: 'skill' as const,
      id: r.id,
      slug: toSlashSlug(r.name),
      name: r.name,
      category: (r.category ?? '').trim() || 'Uncategorized',
      summary: (r.summary ?? '').trim(),
      topics: [...(r.topics ?? [])]
    }))
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))

  return { categories, skills }
}

/**
 * Score a suggestion item against the user's slash fragment.
 * Returns 0 when it does not match. Higher score = shown earlier.
 */
function scoreSuggestion(item: SlashSuggestionItem, rawQuery: string, normQuery: string): number {
  const slug = item.slug.toLowerCase()
  const normSlug = normalizeSlashKey(item.slug)

  if (item.kind === 'category') {
    const label = item.category.toLowerCase()
    const normLabel = normalizeSlashKey(item.category)
    if (slug === rawQuery || normSlug === normQuery || normLabel === normQuery) return 120
    if (slug.startsWith(rawQuery) || normSlug.startsWith(normQuery) || label.startsWith(rawQuery)) return 95
    if (slug.includes(rawQuery) || normSlug.includes(normQuery) || label.includes(rawQuery)) return 70
    if (item.skillNames.some((n) => n.toLowerCase().includes(rawQuery) || normalizeSlashKey(n).includes(normQuery))) {
      return 35
    }
    return 0
  }

  const name = item.name.toLowerCase()
  const normName = normalizeSlashKey(item.name)
  const cat = item.category.toLowerCase()
  const normCat = normalizeSlashKey(item.category)

  if (slug === rawQuery || normSlug === normQuery || normName === normQuery) return 115
  if (slug.startsWith(rawQuery) || normSlug.startsWith(normQuery) || name.startsWith(rawQuery)) return 90
  if (slug.includes(rawQuery) || normSlug.includes(normQuery) || name.includes(rawQuery)) return 65
  if (cat.startsWith(rawQuery) || normCat.startsWith(normQuery)) return 50
  if (cat.includes(rawQuery) || normCat.includes(normQuery)) return 40
  if (item.topics.some((t) => t.toLowerCase().includes(rawQuery) || normalizeSlashKey(t).includes(normQuery))) {
    return 30
  }
  if (item.summary.toLowerCase().includes(rawQuery)) return 15
  return 0
}

/**
 * Return the ordered list of slash suggestions for the current query & filter.
 *
 * When `query` is empty (the user just typed `/`), returns ALL category decks
 * followed by ALL skills so the user can scroll through the entire library and
 * pick either a category deck or an individual skill.
 */
export function filterSlashSuggestions(
  catalog: SlashCatalog,
  query: string,
  mode: SlashFilterMode = 'all'
): SlashSuggestionItem[] {
  const pool: SlashSuggestionItem[] =
    mode === 'categories'
      ? catalog.categories
      : mode === 'skills'
        ? catalog.skills
        : [...catalog.categories, ...catalog.skills]

  const rawQuery = (query ?? '').trim().toLowerCase()
  const normQuery = normalizeSlashKey(rawQuery)
  if (!rawQuery || !normQuery) return pool

  const scored: Array<{ item: SlashSuggestionItem; score: number }> = []
  for (const item of pool) {
    const score = scoreSuggestion(item, rawQuery, normQuery)
    if (score > 0) scored.push({ item, score })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.item.kind !== b.item.kind) return a.item.kind === 'category' ? -1 : 1
    const aLabel = a.item.kind === 'category' ? a.item.category : a.item.name
    const bLabel = b.item.kind === 'category' ? b.item.category : b.item.name
    return aLabel.localeCompare(bLabel)
  })

  return scored.map((s) => s.item)
}

/**
 * Resolve explicit `/token` mentions in `prompt` against installed skills and
 * categories. Matching is separator-insensitive (`-`, `_`, spaces all normalize
 * identically), so `/social_media`, `/social-media`, and `"Social Media"` resolve
 * to the exact same skill deck.
 *
 * Unknown tokens (such as `/model`, `/context`, `/new`, or unrelated slashes)
 * are silently ignored.
 */
export function resolveSlashReferences<T extends { name: string; category: string }>(
  entries: readonly T[],
  prompt: string
): SlashResolvedRefs<T> {
  const mentions = extractSlashMentions(prompt)
  if (mentions.length === 0 || entries.length === 0) {
    return { explicitSkills: [], explicitCategories: [] }
  }

  const skillsByKey = new Map<string, T>()
  const categoriesByKey = new Map<string, { category: string; skills: T[] }>()

  for (const entry of entries) {
    const sKey = normalizeSlashKey(entry.name)
    if (sKey && !skillsByKey.has(sKey)) skillsByKey.set(sKey, entry)

    const cat = (entry.category ?? '').trim() || 'Uncategorized'
    const cKey = normalizeSlashKey(cat)
    if (cKey) {
      const existing = categoriesByKey.get(cKey)
      if (existing) existing.skills.push(entry)
      else categoriesByKey.set(cKey, { category: cat, skills: [entry] })
    }
  }

  const explicitSkills: Array<{ token: string; skill: T }> = []
  const explicitCategories: Array<{ token: string; category: string; skills: T[] }> = []
  const seenSkills = new Set<string>()
  const seenCategories = new Set<string>()

  for (const token of mentions) {
    const key = normalizeSlashKey(token)
    if (!key) continue

    const matchedCategory = categoriesByKey.get(key)
    if (matchedCategory && !seenCategories.has(key)) {
      seenCategories.add(key)
      explicitCategories.push({
        token,
        category: matchedCategory.category,
        skills: [...matchedCategory.skills].sort((a, b) => a.name.localeCompare(b.name))
      })
    }

    const matchedSkill = skillsByKey.get(key)
    if (matchedSkill && !seenSkills.has(key)) {
      seenSkills.add(key)
      explicitSkills.push({ token, skill: matchedSkill })
    }
  }

  return { explicitSkills, explicitCategories }
}
