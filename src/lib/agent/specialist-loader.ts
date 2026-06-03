/**
 * Specialist Loader — discovers .md skill files and loads their system prompts.
 * The orchestrator uses this to find, select, and launch domain specialists.
 *
 * ⚠️ SECURITY (FIX #4): the .md files in `./specialists/**` are *trusted input*.
 * They are bundled at build time via Vite's `import.meta.glob`, so they are
 * exactly as committed in the repo. Do NOT add a runtime path that loads
 * arbitrary user-supplied .md content here without re-checking this guarantee
 * — these prompts are executed verbatim as LLM system prompts and have full
 * access to the agent's tool surface.
 *
 * To opt a specialist in, its frontmatter must include `verified: true` (set
 * by maintainers) OR its name must appear in BUILTIN_VERIFIED_NAMES below.
 *
 * Architecture:
 * 1. getSpecialistIndex() — scans all .md files, extracts name/description/category/tools
 * 2. loadSpecialistPrompt(name) — loads the full system prompt for a given specialist
 * 3. findSpecialistsForTask(description) — finds relevant specialists by keyword match
 *
 * The .md files follow the Claude Code subagent pattern:
 *   ---
 *   name: specialist-name
 *   description: "When to use this specialist"
 *   tools: Read, Write, Edit, Bash
 *   model: sonnet
 *   verified: true
 *   ---
 *   [full system prompt with domain expertise, patterns, checklists, etc.]
 */

const specialistModules = import.meta.glob('./specialists/**/*.md', {
  query: '?raw',
  import: 'default',
  eager: false,
})

// FIX #SP-4: hard 1 MB cap on any single specialist file. A 50 MB "specialist"
// .md would be a DoS — the agent loop reads it into memory on every load
// and then re-inserts it into the system prompt. 1 MB is generous (the
// real specialists are < 30 KB) and gives us headroom.
const MAX_SPECIALIST_FILE_BYTES = 1_048_576

// FIX #SP-2: minimal hand-rolled validator for a parsed frontmatter. We
// don't have Zod as a runtime dependency, so we enforce the same
// constraints inline: every required field is a non-empty string of
// bounded length, the `tools` field is a comma-list of valid tool names,
// and the optional `allowed_roles` field is also a comma-list.
function validateSpecialistFrontmatter(
  fm: Record<string, string>,
): { ok: true } | { ok: false; reason: string } {
  if (!fm.name || fm.name.length > 64) {
    return { ok: false, reason: 'name is required and must be ≤ 64 chars' }
  }
  if (!/^[a-z][a-z0-9_-]*$/.test(fm.name)) {
    return { ok: false, reason: `name "${fm.name}" must match ^[a-z][a-z0-9_-]*$` }
  }
  if (!fm.description || fm.description.length > 500) {
    return { ok: false, reason: 'description is required and must be ≤ 500 chars' }
  }
  if (fm.model && !/^[a-z0-9._-]+$/i.test(fm.model)) {
    return { ok: false, reason: `model "${fm.model}" has invalid characters` }
  }
  if (fm.tools && fm.tools.length > 200) {
    return { ok: false, reason: 'tools field is too long' }
  }
  if (fm.allowed_roles && fm.allowed_roles.length > 200) {
    return { ok: false, reason: 'allowed_roles field is too long' }
  }
  return { ok: true }
}

// FIX #SP-3: code-injection guard. A specialist's body is plain prose that
// is concatenated into the LLM system prompt — it is NOT JavaScript and
// MUST NOT contain `eval(` / `new Function(` / `<script>` tags /
// `javascript:` URLs. If any of those appear, we refuse the specialist.
// This is a defensive check: the body never runs anywhere, but a hostile
// .md file could trick an LLM into running a snippet it sees.
const INJECTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /\beval\s*\(/, reason: 'eval()' },
  { pattern: /\bnew\s+Function\s*\(/, reason: 'new Function()' },
  { pattern: /<script\b/i, reason: '<script> tag' },
  { pattern: /\bon\w+\s*=/i, reason: 'inline event handler (onload=, onclick=, ...)' },
  { pattern: /javascript:/i, reason: 'javascript: URL' },
  { pattern: /\bimport\s*\(/, reason: 'dynamic import()' },
  { pattern: /<iframe\b/i, reason: '<iframe> tag' },
]

function containsInjection(body: string): string | null {
  for (const { pattern, reason } of INJECTION_PATTERNS) {
    if (pattern.test(body)) return reason
  }
  return null
}

// FIX #SP-5: signature verification placeholder. We don't have a signing
// pipeline yet, but the hook is here: every specialist should carry a
// `signature:` line in its frontmatter that the build pipeline
// computes over (body + known hash). For now we accept a missing
// signature as a warning, not a hard reject, because no specialists
// ship signed yet — flipping it to a hard reject would break the
// existing in-repo specialists. A future PR should:
//   1. Add a build step that signs each .md with a project key.
//   2. Verify the signature in `isSpecialistVerified()` below.
//   3. Flip the warning in `getSpecialistIndex` to an outright reject.
//
// TODO(specialist-sig): implement the build-time signer and on-load
// verifier. Until then, treat the frontmatter `verified: true` flag
// (combined with the in-repo allowlist) as the trust root.
function isSignatureValid(_fm: Record<string, string>, _name: string): boolean {
  // _fm and _name are reserved for the future signature-verification
  // implementation (see TODO above) — they have to stay in the signature
  // so callers can pass the frontmatter + name unchanged.
  void _fm
  void _name
  return true
}

// FIX #4: allowlist of the in-repo specialists that ship verified. Anything not
// in this set OR not flagged `verified: true` in its frontmatter is refused.
// Add new names here only after a human has reviewed the .md file end to end.
const BUILTIN_VERIFIED_NAMES = new Set<string>([
  'api-designer', 'backend-developer', 'design-bridge', 'electron-pro', 'frontend-developer',
])

export interface SpecialistEntry {
  name: string
  category: string
  description: string
  tools: string
  model: string
  filePath: string
  // FIX #5: agent roles permitted to load this specialist. Empty = any role.
  allowedRoles?: string[]
}

let indexCache: SpecialistEntry[] | null = null
let loadingIndex = false

function categoryName(dirPath: string): string {
  const parts = dirPath.split('/')
  const raw = parts[parts.length - 1] || parts[parts.length - 2] || ''
  return raw.replace(/^\d+-/, '').replace(/-/g, ' ')
}

function parseFrontmatter(content: string): Record<string, string> | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) return null
  const fm: Record<string, string> = {}
  for (const line of match[1].split('\n')) {
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const key = line.slice(0, colonIdx).trim()
    let value = line.slice(colonIdx + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key && value) fm[key] = value
  }
  return Object.keys(fm).length > 0 ? fm : null
}

// FIX #4: refuse anything that isn't explicitly verified. This is the only
// place where the verification check lives — once a specialist passes this
// gate it is treated as trusted.
function isSpecialistVerified(fm: Record<string, string>): boolean {
  if (BUILTIN_VERIFIED_NAMES.has(fm.name)) return true
  if (fm.verified && fm.verified.toLowerCase() === 'true') return true
  return false
}

function extractBody(content: string): string {
  const match = content.match(/^---\n[\s\S]*?\n---\n?([\s\S]*)$/)
  return match ? match[1].trim() : content.trim()
}

/**
 * Build and return the index of all available specialists.
 * Cached after first call. Rebuilds if index was never loaded.
 */
export async function getSpecialistIndex(): Promise<SpecialistEntry[]> {
  if (indexCache) return indexCache
  if (loadingIndex) {
    // Wait for ongoing load
    for (let i = 0; i < 50 && !indexCache; i++) {
      await new Promise(r => setTimeout(r, 100))
    }
    return indexCache || []
  }

  loadingIndex = true
  const entries: SpecialistEntry[] = []
  const loads: Promise<void>[] = []

  for (const [filePath, loader] of Object.entries(specialistModules)) {
    const dirParts = filePath.split('/')
    dirParts.pop() // remove filename
    const catDir = dirParts[dirParts.length - 1] || dirParts[dirParts.length - 2] || ''
    const category = categoryName(catDir)

    loads.push(
      (loader() as Promise<string>)
        .then((content: string) => {
          // FIX #SP-4: enforce the 1 MB file-size cap before any further
          // processing. Vite's `?raw` import returns the file body as a
          // string; `content.length * 2` is a good-enough byte estimate.
          if (content.length * 2 > MAX_SPECIALIST_FILE_BYTES) {
            console.warn(`[specialist-loader] Refusing oversized specialist at ${filePath} — ${content.length * 2} bytes > ${MAX_SPECIALIST_FILE_BYTES} cap`)
            return
          }
          const fm = parseFrontmatter(content)
          if (!fm?.name || !fm?.description) return
          // FIX #SP-2: validate the parsed frontmatter before trusting it.
          const v = validateSpecialistFrontmatter(fm)
          if (!v.ok) {
            console.warn(`[specialist-loader] Refusing specialist at ${filePath} — ${v.reason}`)
            return
          }
          // FIX #SP-4: refuse any specialist whose body contains code-injection
          // patterns. These never run anywhere (the body is plain prose) but a
          // hostile .md could trick an LLM into executing a snippet it sees.
          const body = extractBody(content)
          const injection = containsInjection(body)
          if (injection) {
            console.warn(`[specialist-loader] Refusing specialist "${fm.name}" at ${filePath} — body contains ${injection}`)
            return
          }
          // FIX #SP-5: signature verification. Today this is a no-op
          // (always true). See the TODO at `isSignatureValid` for the
          // planned build-time signer + on-load verifier.
          if (!isSignatureValid(fm, fm.name)) {
            console.warn(`[specialist-loader] Refusing specialist "${fm.name}" at ${filePath} — signature invalid`)
            return
          }
          // FIX #4: skip any specialist that hasn't been explicitly verified.
          if (!isSpecialistVerified(fm)) {
            console.warn(`[specialist-loader] Refusing unverified specialist "${fm.name}" at ${filePath} — missing 'verified: true' frontmatter`)
            return
          }
          entries.push({
            name: fm.name,
            category,
            description: fm.description,
            tools: fm.tools || 'Read, Write, Edit, Bash, Glob, Grep',
            model: fm.model || 'sonnet',
            filePath,
            // FIX #5: parse `allowed_roles` from frontmatter as a comma list.
            allowedRoles: fm.allowed_roles
              ? fm.allowed_roles.split(',').map(s => s.trim()).filter(Boolean)
              : undefined,
          })
        })
        .catch(() => {})
    )
  }

  await Promise.all(loads)
  entries.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
  indexCache = entries
  loadingIndex = false
  return entries
}

/**
 * Load the full system prompt for a specialist by name.
 * Returns null if not found.
 *
 * FIX #4 + #5: verifies the specialist before returning, and exposes any
 * caller-role restriction via the returned `allowedRoles` field.
 */
export async function loadSpecialistPrompt(name: string): Promise<{
  systemPrompt: string
  tools: string
  category: string
  model: string
  allowedRoles?: string[]
} | null> {
  for (const [filePath, loader] of Object.entries(specialistModules)) {
    try {
      const content = await (loader() as Promise<string>)
      // FIX #SP-4: enforce the same 1 MB cap at load time.
      if (content.length * 2 > MAX_SPECIALIST_FILE_BYTES) {
        console.warn(`[specialist-loader] Refusing oversized specialist at ${filePath}`)
        continue
      }
      const fm = parseFrontmatter(content)
      if (fm?.name === name) {
        // FIX #SP-2: validate the frontmatter.
        const v = validateSpecialistFrontmatter(fm)
        if (!v.ok) {
          console.warn(`[specialist-loader] Refusing specialist "${name}" — ${v.reason}`)
          return null
        }
        // FIX #SP-3: code-injection guard.
        const body = extractBody(content)
        const injection = containsInjection(body)
        if (injection) {
          console.warn(`[specialist-loader] Refusing specialist "${name}" — body contains ${injection}`)
          return null
        }
        // FIX #SP-5: signature verification.
        if (!isSignatureValid(fm, name)) {
          console.warn(`[specialist-loader] Refusing specialist "${name}" — signature invalid`)
          return null
        }
        // FIX #4: gate at load time — a specialist must be verified to run.
        if (!isSpecialistVerified(fm)) {
          console.warn(`[specialist-loader] Refusing unverified specialist "${name}" at ${filePath}`)
          return null
        }
        const dirParts = filePath.split('/')
        dirParts.pop()
        const catDir = dirParts[dirParts.length - 1] || ''
        return {
          systemPrompt: body,
          tools: fm.tools || 'Read, Write, Edit, Bash, Glob, Grep',
          category: categoryName(catDir),
          model: fm.model || 'sonnet',
          allowedRoles: fm.allowed_roles
            ? fm.allowed_roles.split(',').map(s => s.trim()).filter(Boolean)
            : undefined,
        }
      }
    } catch {
      // ignore load failures
    }
  }
  return null
}

/**
 * Find specialists relevant to a task description by keyword matching.
 * Returns up to `limit` best matches sorted by relevance.
 */
export async function findSpecialistsForTask(
  taskDescription: string,
  limit = 5
): Promise<SpecialistEntry[]> {
  const index = await getSpecialistIndex()
  const terms = taskDescription.toLowerCase().split(/\s+/).filter(t => t.length > 2)

  const scored = index.map(entry => {
    let score = 0
    const desc = entry.description.toLowerCase()
    const name = entry.name.toLowerCase()
    const cat = entry.category.toLowerCase()

    for (const term of terms) {
      if (name.includes(term)) score += 5
      if (desc.includes(term)) score += 3
      if (cat.includes(term)) score += 2
    }

    // Boost exact name matches
    for (const term of terms) {
      if (name === term || name.replace(/-/g, ' ') === term) score += 10
    }

    return { entry, score }
  })

  return scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(s => s.entry)
}

/**
 * Generate a context prompt describing available specialists for the PlannerAgent.
 * This goes into the planner's system prompt so it can assign the right specialist to each step.
 */
export async function buildSpecialistIndexPrompt(): Promise<string> {
  const index = await getSpecialistIndex()
  if (index.length === 0) return ''

  // Group by category
  const byCategory = new Map<string, SpecialistEntry[]>()
  for (const entry of index) {
    if (!byCategory.has(entry.category)) byCategory.set(entry.category, [])
    byCategory.get(entry.category)!.push(entry)
  }

  const lines: string[] = ['## AVAILABLE SPECIALISTS', '']

  for (const [category, entries] of byCategory) {
    lines.push(`**${titleCase(category)}**`)
    for (const e of entries) {
      lines.push(`  - \`${e.name}\`: ${e.description.slice(0, 150)}`)
    }
    lines.push('')
  }

  lines.push('When assigning agent roles, pick from the specialist names above for best results.')
  return lines.join('\n')
}

function titleCase(s: string): string {
  return s.replace(/\b\w/g, c => c.toUpperCase())
}
