import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { createLogger } from '@shared/logger'
import { dataDir } from '../core/paths'
import type { SkillRepoCandidate } from '@shared/ipc'
import { safeFetch } from '../security/SafeFetch'
import { parseSkillDoc, deriveSummary, type ParsedSkillDoc } from './skillDoc'

const log = createLogger('marketplace:sources')
const exec = promisify(execFile)

/**
 * Skill sources beyond ClawHub: the local filesystem and public git repositories.
 *
 * ── Why ──────────────────────────────────────────────────────────────────────
 * The marketplace could only install from ClawHub's HTTP API, so a skill library
 * distributed as a git repo (the common case — `SKILL.md` + `references/` per
 * skill, the Agent Skills convention shared by Claude Code, Cursor, OpenClaw and
 * others) had no install route at all. This module adds both:
 *
 *   • {@link scanSkillsDir} — read skills already on disk. Follows SYMLINKS on
 *     purpose: the conventional layout symlinks each skill from a shared store
 *     (e.g. `~/.claude/skills/x -> ~/.agents/skills/x`), so an lstat-based walk
 *     would find nothing but links.
 *   • {@link cloneSkillRepo} — shallow-clone a public repo into the app's own
 *     skills directory, then scan it with the same walker.
 */

/** Default roots scanned for locally-installed skills. */
export function defaultSkillRoots(): string[] {
  const home = os.homedir()
  return [
    path.join(dataDir(), 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.claude', 'skills')
  ]
}

/** Where cloned repositories are materialized. */
export function skillRepoRoot(): string {
  return path.join(dataDir(), 'skills')
}

/** Subdirectories that commonly hold the skill set inside a repository. */
const REPO_SKILL_SUBDIRS: readonly string[] = ['skills', 'src/skills', '.claude/skills']

/** Candidate document filenames inside one skill directory. */
const DOC_NAMES: readonly string[] = ['SKILL.md', 'skill.md', 'Skill.md']

/** Hard caps so a pathological tree can never exhaust memory or time. */
const MAX_SKILLS_PER_ROOT = 400
const MAX_BODY_BYTES = 256 * 1024
const MAX_WALK_DEPTH = 3

/** A skill discovered on disk, ready to be turned into a marketplace record. */
export interface DiscoveredSkill {
  /** Stable identifier fragment — the skill's directory name. */
  slug: string
  /** Display name (frontmatter `name`, else the directory name). */
  name: string
  /** One-line index summary. */
  summary: string
  /** Grouping label for the skill index. */
  category: string
  topics: string[]
  /** Full document body, frontmatter removed. */
  body: string
  /** Absolute directory, so `references/` stays reachable after install. */
  dir: string
  /** The parsed document, for callers that want the raw frontmatter. */
  doc: ParsedSkillDoc
}

/** Read a skill document from a directory, or null when it holds none. */
async function readSkillDoc(dir: string): Promise<string | null> {
  for (const name of DOC_NAMES) {
    try {
      const file = path.join(dir, name)
      const stat = await fs.stat(file)
      if (!stat.isFile()) continue
      if (stat.size > MAX_BODY_BYTES) {
        log.warn(`skipping oversized skill document (${stat.size} bytes): ${file}`)
        continue
      }
      return await fs.readFile(file, 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EACCES' || code === 'EPERM') {
        log.warn('permission denied reading skill document', { dir, name, code })
      }
    }
  }
  return null
}

/**
 * Resolve which directory of `root` actually contains the skills. A repository
 * usually nests them under `skills/`, whereas a user's skills directory holds
 * them at the top level.
 */
async function resolveSkillsBase(root: string): Promise<string> {
  for (const sub of REPO_SKILL_SUBDIRS) {
    const candidate = path.join(root, sub)
    try {
      const stat = await fs.stat(candidate)
      if (stat.isDirectory()) return candidate
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EACCES' || code === 'EPERM') {
        log.warn('permission denied inspecting skill subdirectory', { candidate, code })
      }
    }
  }
  return root
}

/**
 * Walk `base` for skill directories, descending up to {@link MAX_WALK_DEPTH}
 * levels so topic-grouped layouts (`<base>/<topic>/<skill>/SKILL.md`) are found
 * as well as flat ones. `stat` (not `lstat`) is used deliberately so symlinked
 * skills resolve — the conventional layout is built from symlinks.
 *
 * `categoryHint` carries the enclosing directory name down the walk, which is
 * what gives grouped repositories a meaningful category.
 */
async function walkSkills(
  base: string,
  depth: number,
  categoryHint: string | undefined,
  out: DiscoveredSkill[],
  fallbackCategory: string
): Promise<void> {
  if (depth > MAX_WALK_DEPTH || out.length >= MAX_SKILLS_PER_ROOT) return
  let entries: string[]
  try {
    entries = await fs.readdir(base)
  } catch (err) {
    log.debug('skill directory unreadable', base, err)
    return
  }
  for (const entry of entries.sort()) {
    if (out.length >= MAX_SKILLS_PER_ROOT) return
    if (entry.startsWith('.') || entry === 'node_modules') continue
    const dir = path.join(base, entry)
    let real: string
    try {
      const stat = await fs.stat(dir)
      if (!stat.isDirectory()) continue
      // Resolve to the real path for storage. NOT a containment check: the
      // conventional layout symlinks skills OUT of this root to a shared store,
      // so requiring containment would reject exactly the setup we must support.
      // Safety here comes from the roots being app-chosen, not user-supplied.
      real = await fs.realpath(dir)
    } catch (err) {
      // A broken symlink or a permission-denied entry — skip it, keep scanning.
      log.debug('skipping unreadable skill entry', dir, err)
      continue
    }
    const markdown = await readSkillDoc(dir)
    if (markdown !== null) {
      const doc = parseSkillDoc(markdown)
      const body = doc.body.trim()
      // A document with neither body nor frontmatter carries nothing usable.
      if (!body && !doc.hadFrontmatter) continue
      out.push({
        slug: entry,
        name: doc.name || entry,
        summary: deriveSummary(doc),
        category: doc.category ?? categoryHint ?? fallbackCategory,
        topics: doc.topics,
        body,
        dir: real,
        doc
      })
      // A skill directory is a leaf — never descend into its `references/`.
      continue
    }
    await walkSkills(dir, depth + 1, entry, out, fallbackCategory)
  }
}

/** Minimum skills sharing a slug prefix before it becomes a category. */
const CATEGORY_MIN_MEMBERS = 2

/**
 * Infer categories from shared slug prefixes for skills that declare none.
 *
 * A large real-world library often ships flat with only `name` + `description` in
 * frontmatter — a scan of a 106-skill repo produced a single undifferentiated
 * group, which makes the skill index useless for routing. Slug prefixes carry the
 * grouping in practice (`linkedin-growth`, `linkedin-post-writer`,
 * `linkedin-company-pages` → `linkedin`), so a prefix shared by at least
 * {@link CATEGORY_MIN_MEMBERS} skills is promoted to a category.
 *
 * Only applied where the document did NOT state a category — an explicit
 * frontmatter value always wins. Pure + exported for tests.
 */
export function inferCategories(skills: DiscoveredSkill[], fallbackCategory: string): DiscoveredSkill[] {
  const counts = new Map<string, number>()
  for (const s of skills) {
    const prefix = s.slug.split('-')[0]
    if (!prefix || prefix.length < 2) continue
    counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
  }
  return skills.map((s) => {
    // An explicitly-declared category is authoritative.
    if (s.doc.category) return s
    const prefix = s.slug.split('-')[0]
    if (prefix && (counts.get(prefix) ?? 0) >= CATEGORY_MIN_MEMBERS) {
      return { ...s, category: prefix }
    }
    return { ...s, category: s.category || fallbackCategory }
  })
}

/**
 * Discover every skill under `root`. Returns an empty array when the root does
 * not exist, so a missing conventional directory is not an error.
 */
export async function scanSkillsDir(root: string, fallbackCategory = 'Local'): Promise<DiscoveredSkill[]> {
  try {
    const stat = await fs.stat(root)
    if (!stat.isDirectory()) return []
  } catch (err) {
    // A missing conventional directory is normal, not a failure.
    log.debug('skill root absent', root, err)
    return []
  }
  const base = await resolveSkillsBase(root)
  const out: DiscoveredSkill[] = []
  await walkSkills(base, 0, undefined, out, fallbackCategory)
  const categorized = inferCategories(out, fallbackCategory)
  log.info(`discovered ${categorized.length} skill(s) under ${root}`)
  return categorized
}

// ── git repository source ────────────────────────────────────────────────────

/** `owner/repo`, or a full https git URL. */
const REPO_SHORTHAND_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

/**
 * Normalize a repository reference into a clone URL + a stable local directory
 * name. Only https is accepted: an `ssh://`/`git@` remote would pull in the
 * user's SSH agent, and a `file://` remote would let a crafted string clone from
 * an arbitrary local path.
 *
 * Returns null when the reference is not an acceptable public https repo.
 */
export function parseRepoRef(ref: string): { url: string; dirName: string } | null {
  const raw = (ref ?? '').trim().replace(/\.git$/, '')
  if (!raw) return null
  if (REPO_SHORTHAND_RE.test(raw)) {
    const [owner, repo] = raw.split('/')
    if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') return null
    return { url: `https://github.com/${owner}/${repo}.git`, dirName: `github.com__${owner}__${repo}` }
  }
  let u: URL
  try {
    u = new URL(raw)
  } catch (err) {
    log.debug('not a parseable repository URL', raw, err)
    return null
  }
  if (u.protocol !== 'https:') return null
  // Credentials embedded in the URL would be written into the git remote config.
  if (u.username || u.password) return null
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host) ||
    host === '::1' ||
    host === '::' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:') ||
    host.startsWith('::ffff:')
  ) {
    log.warn('parseRepoRef: rejected non-public repository host', { host })
    return null
  }
  const segments = u.pathname.split('/').filter(Boolean)
  if (segments.length < 2) return null
  if (segments.some((s) => s === '.' || s === '..' || s.includes('\\'))) return null
  const hostSlug = host.replace(/[^A-Za-z0-9._-]/g, '-')
  const repoSlug = segments.slice(-2).join('__').replace(/[^A-Za-z0-9._-]/g, '-')
  return { url: `${u.origin}${u.pathname}.git`, dirName: `${hostSlug}__${repoSlug}` }
}

/** Bound on the clone so a hostile/huge repo can't hang the install. */
const CLONE_TIMEOUT_MS = 90_000

/** Repo names too generic to be a useful category label. */
const GENERIC_REPO_NAMES: ReadonlySet<string> = new Set(['skills', 'agent-skills', 'claude-skills', 'main', 'repo'])

/**
 * Human-readable category label for a cloned repo, used as the fallback for
 * skills that declare no category of their own.
 *
 * The raw `owner__repo` directory name reads badly in the skill census the agent
 * sees (`social-media-skills__skills`). When the repo half is generic the owner
 * half carries the meaning, so it wins — and a redundant `-skills` suffix is
 * dropped: `social-media-skills__skills` → `social-media`. Pure, for tests.
 */
export function repoCategoryLabel(dirName: string): string {
  const parts = (dirName ?? '').split('__').filter(Boolean)
  const repo = parts[parts.length - 1] ?? ''
  const owner = parts.length > 1 ? (parts[0] ?? '') : ''
  const chosen = GENERIC_REPO_NAMES.has(repo.toLowerCase()) && owner ? owner : repo
  const trimmed = chosen.replace(/[-_]?skills?$/i, '').replace(/^[-_]+|[-_]+$/g, '')
  return trimmed || chosen || 'Repository'
}

/**
 * Shallow-clone (or fast-forward) a public https repo into the app's skills
 * directory and return the local path.
 *
 * `execFile` with an argument array — never a shell string — so no part of the
 * reference can be interpreted as a shell metacharacter. `--depth 1` keeps it
 * cheap, and the environment is scrubbed of git's interactive prompts so a
 * private repo fails fast instead of blocking on a credential prompt.
 */
export async function cloneSkillRepo(ref: string): Promise<{ dir: string; dirName: string }> {
  const parsed = parseRepoRef(ref)
  if (!parsed) {
    throw new Error(`Not an installable repository reference: "${ref}". Use "owner/repo" or an https URL.`)
  }
  const root = skillRepoRoot()
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  const dir = path.join(root, parsed.dirName)
  // Never prompt for credentials — fail fast on a private/nonexistent repo.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GCM_INTERACTIVE: 'never' }
  const opts = { timeout: CLONE_TIMEOUT_MS, env, windowsHide: true }

  const alreadyCloned = await fs
    .stat(path.join(dir, '.git'))
    .then((s) => s.isDirectory())
    .catch(() => false)

  try {
    if (alreadyCloned) {
      // Update in place so re-installing picks up upstream changes.
      await exec('git', ['-C', dir, 'fetch', '--depth', '1', 'origin'], opts)
      await exec('git', ['-C', dir, 'reset', '--hard', 'FETCH_HEAD'], opts)
      log.info(`updated skill repo ${parsed.dirName}`)
    } else {
      await exec('git', ['clone', '--depth', '1', '--single-branch', parsed.url, dir], opts)
      log.info(`cloned skill repo ${parsed.url} → ${dir}`)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/not found|repository .* does not exist|authentication/i.test(msg)) {
      throw new Error(`Repository not found or not public: ${parsed.url}`)
    }
    if (/ENOENT/.test(msg)) throw new Error('git is not installed, so repository skills cannot be installed.')
    if (/timed out|ETIMEDOUT/i.test(msg)) throw new Error(`Cloning ${parsed.url} timed out.`)
    throw new Error(`Could not clone ${parsed.url}: ${msg}`)
  }
  return { dir, dirName: parsed.dirName }
}

// ── GitHub high-star discovery ───────────────────────────────────────────────

/**
 * Discover skill repositories on GitHub, most-starred first.
 *
 * ── Why ──────────────────────────────────────────────────────────────────────
 * {@link cloneSkillRepo}/`installSkillRepo` can already pull ANY public repo, but
 * only when the caller already knows its `owner/repo`. There was no way to FIND
 * the high-quality libraries in the first place. This closes that gap: it queries
 * the GitHub repository-search API (ranked by stars) so the agent — or the
 * Marketplace UI — can surface the top skill libraries for a topic and hand a
 * chosen `ref` straight to the existing install path.
 *
 * Discovery is a pure READ: it never clones or installs. Installing a discovered
 * repo stays a separate, explicit (approval-gated) step.
 */

/** GitHub repository-search endpoint (public; no auth required). */
const GITHUB_SEARCH_ENDPOINT = 'https://api.github.com/search/repositories'

/** Hard cap on results, so a large `limit` can't inflate a tool response. */
const MAX_DISCOVER_RESULTS = 25

/** Bound on the search request — a slow API must not hang the tool/turn. */
const DISCOVER_TIMEOUT_MS = 15_000

/**
 * Build the GitHub repo-search `q` for skill discovery. The agent-skills
 * ecosystem tags its repos with the word "skills" in the name/description/topics,
 * so a bare topic query ("content creation") is biased toward that ecosystem by
 * appending `skills` when the term is absent. Empty input falls back to the
 * ecosystem at large. Pure + exported for tests.
 */
export function buildRepoSearchQuery(query: string): string {
  const terms = (query ?? '').replace(/\s+/g, ' ').trim()
  if (!terms) return 'agent skills claude skills'
  return /skill/i.test(terms) ? terms : `${terms} skills`
}

/**
 * Map ONE GitHub search item to a candidate, or null when it is unusable or
 * undesirable as an install target (a fork or an archived repo is noise). Pure.
 */
export function toRepoCandidate(raw: unknown): SkillRepoCandidate | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.fork === true || r.archived === true) return null
  const fullName = typeof r.full_name === 'string' ? r.full_name : ''
  // Must be a clean `owner/repo` — the same shape installSkillRepo accepts.
  if (!REPO_SHORTHAND_RE.test(fullName)) return null
  const [owner, name] = fullName.split('/') as [string, string]
  const stars = typeof r.stargazers_count === 'number' && Number.isFinite(r.stargazers_count) ? r.stargazers_count : 0
  const description =
    typeof r.description === 'string' ? r.description.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  const url =
    typeof r.html_url === 'string' && /^https:\/\/github\.com\//.test(r.html_url)
      ? r.html_url
      : `https://github.com/${fullName}`
  const topics = Array.isArray(r.topics)
    ? r.topics.filter((t): t is string => typeof t === 'string').map((t) => t.toLowerCase()).slice(0, 12)
    : []
  const pushedAt = typeof r.pushed_at === 'string' ? r.pushed_at : ''
  return { ref: fullName, owner, name, url, stars, description, topics, pushedAt }
}

/**
 * Query GitHub for the most-starred public skill repositories matching `query`.
 *
 * Routed through {@link safeFetch} so it inherits the app's SSRF firewall (the
 * host, api.github.com, is public). NO credentials are required — an optional
 * `GITHUB_TOKEN` / `GITHUB_PERSONAL_ACCESS_TOKEN` in the environment is used
 * ONLY to raise GitHub's anonymous rate limit and is sent to nowhere but GitHub.
 * Returns star-ranked candidates; forks and archived repos are dropped.
 */
export async function discoverSkillRepos(
  query: string,
  opts: { limit?: number; signal?: AbortSignal } = {}
): Promise<SkillRepoCandidate[]> {
  const limit = Math.max(1, Math.min(MAX_DISCOVER_RESULTS, Math.floor(opts.limit ?? 12)))
  const q = buildRepoSearchQuery(query)
  // Over-fetch a little so post-filtering (forks/archived) still fills `limit`.
  const perPage = Math.min(MAX_DISCOVER_RESULTS, limit * 2)
  const url =
    `${GITHUB_SEARCH_ENDPOINT}?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${perPage}`

  const token = (process.env.GITHUB_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN || '').trim()
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28'
  }
  if (token) headers.authorization = `Bearer ${token}`

  let res
  try {
    res = await safeFetch(url, { headers, timeoutMs: DISCOVER_TIMEOUT_MS, ...(opts.signal ? { signal: opts.signal } : {}) })
  } catch (err) {
    throw new Error(`GitHub search failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  // 403 (unauthenticated search cap: ~10/min) and 429 are the expected throttles.
  if (res.status === 403 || res.status === 429) {
    throw new Error(
      'GitHub search is rate-limited right now — set a GITHUB_TOKEN to raise the limit, or retry in a minute.'
    )
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GitHub search returned HTTP ${res.status}.`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(res.body)
  } catch (err) {
    const ct = res.contentType || 'unknown'
    throw new Error(
      `GitHub search returned non-JSON response (HTTP ${res.status}, content-type=${ct}): ${err instanceof Error ? err.message : String(err)}`
    )
  }
  const items = Array.isArray((parsed as { items?: unknown }).items)
    ? (parsed as { items: unknown[] }).items
    : []
  const out: SkillRepoCandidate[] = []
  for (const raw of items) {
    const cand = toRepoCandidate(raw)
    if (cand) out.push(cand)
    if (out.length >= limit) break
  }
  log.info(`discovered ${out.length} skill repo(s) for "${q}"`)
  return out
}
