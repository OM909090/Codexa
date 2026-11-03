import type { SkillSourceKind, SkillInstallSpec } from '@shared/ipc'
import { RETIRED_WORKSPACE_IDS, WORKSPACE_IDS, type WorkspaceId } from '@shared/types'

/**
 * SKILL.md parsing for the Agent Skills convention (`SKILL.md` + YAML
 * frontmatter carrying at minimum `name` and `description`).
 *
 * ── Why this module exists ───────────────────────────────────────────────────
 * The previous install path called `stripFrontmatter()` and DISCARDED the result,
 * then truncated the remaining body to 1600 characters. That threw away exactly
 * the two things needed to route skills by category:
 *
 *   • `description` — the one-line summary the always-on index needs, and
 *   • `name` / topic metadata — what groups a large library into categories.
 *
 * It also produced a false `empty SKILL.md` failure for reference-heavy skills:
 * the frontmatter was stripped BEFORE the emptiness check, so a skill whose
 * SKILL.md is mostly frontmatter plus pointers into `references/` failed to
 * install at all.
 *
 * Everything here is pure and dependency-free so it is directly testable.
 */

/** Parsed SKILL.md: its frontmatter fields plus the body with frontmatter removed. */
export interface ParsedSkillDoc {
  /** Frontmatter `name`, when present. */
  name?: string
  /** Frontmatter `description` — the index summary. */
  description?: string
  /** Frontmatter topic/category keywords, normalized to a string array. */
  topics: string[]
  /** Frontmatter `category`/`topic` when the document states one explicitly. */
  category?: string
  /** Frontmatter `workspaces` — which workspaces this skill is offered to. */
  workspaces?: string[]
  /** The document body with any leading frontmatter block removed. */
  body: string
  /** True when a frontmatter block was found and parsed. */
  hadFrontmatter: boolean
}

/** Matches a leading YAML frontmatter block delimited by `---` lines. */
const FRONTMATTER_RE = /^\uFEFF?\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

/** Keys we read as a comma/bracket list of topics. */
const TOPIC_KEYS = new Set(['topics', 'tags', 'keywords'])

/**
 * Strip surrounding quotes and trailing inline comments from a YAML scalar.
 * Intentionally minimal — this is not a YAML implementation, just enough to read
 * the flat `key: value` frontmatter the Agent Skills convention specifies.
 */
function scalar(raw: string): string {
  let v = raw.trim()
  // Drop a trailing `# comment` only when it is not inside quotes.
  if (!/^["']/.test(v)) v = v.replace(/\s+#.*$/, '').trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1)
  }
  return v.trim()
}

/** Parse a flow list (`[a, b]`) or comma-separated scalar into string items. */
function listValue(raw: string): string[] {
  const v = scalar(raw)
  const inner = v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v
  return inner
    .split(',')
    .map((s) => scalar(s))
    .filter((s) => s.length > 0)
}

/**
 * Parse a SKILL.md document. Never throws: a malformed or absent frontmatter
 * block yields `hadFrontmatter: false` with the whole input as the body, so an
 * unconventional skill still installs rather than failing.
 */
export function parseSkillDoc(markdown: string): ParsedSkillDoc {
  const src = typeof markdown === 'string' ? markdown : ''
  const match = FRONTMATTER_RE.exec(src)
  if (!match) {
    return { topics: [], body: src.trim(), hadFrontmatter: false }
  }
  const block = match[1] ?? ''
  const body = src.slice(match[0].length).trim()

  const out: ParsedSkillDoc = { topics: [], body, hadFrontmatter: true }
  const lines = block.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const key = (kv[1] ?? '').toLowerCase()
    let rawValue = kv[2] ?? ''

    // BLOCK SCALARS (`key: >-`, `>`, `|`, `|-`, `|+`). Real skill libraries write
    // long descriptions this way, and reading the indicator as the value yielded
    // a literal ">-" as the summary — observed across an entire 106-skill repo.
    const indicator = /^([>|])([+-]?)\s*$/.exec(rawValue.trim())
    if (indicator) {
      const folded = indicator[1] === '>'
      const collected: string[] = []
      // Consume the indented continuation block.
      while (i + 1 < lines.length) {
        const next = lines[i + 1] ?? ''
        // A blank line belongs to the block; a non-indented, non-blank line ends it.
        if (next.trim() !== '' && !/^\s/.test(next)) break
        collected.push(next.trim())
        i++
      }
      // Folded (`>`) joins lines with spaces; literal (`|`) preserves newlines.
      rawValue = folded
        ? collected.join(' ').replace(/\s+/g, ' ').trim()
        : collected.join('\n').trim()
    } else if (rawValue.trim() === '' && (TOPIC_KEYS.has(key) || key === 'workspaces')) {
      // BLOCK SEQUENCE (`topics:`/`workspaces:` then `- item` lines).
      const items: string[] = []
      while (i + 1 < lines.length) {
        const seq = /^\s*-\s+(.*)$/.exec(lines[i + 1] ?? '')
        if (!seq) break
        const item = scalar(seq[1] ?? '')
        if (item) items.push(item)
        i++
      }
      if (key === 'workspaces') out.workspaces = [...(out.workspaces ?? []), ...items]
      else out.topics.push(...items)
      continue
    }

    if (TOPIC_KEYS.has(key)) {
      out.topics.push(...listValue(rawValue))
      continue
    }
    if (key === 'workspaces') {
      out.workspaces = [...(out.workspaces ?? []), ...listValue(rawValue)]
      continue
    }
    const value = indicator ? rawValue.trim() : scalar(rawValue)
    if (!value) continue
    if (key === 'name') out.name ??= value
    else if (key === 'description' || key === 'summary') out.description ??= value
    else if (key === 'category' || key === 'topic' || key === 'pack') out.category ??= value
  }

  // De-duplicate, case-insensitively, preserving first-seen order.
  const seen = new Set<string>()
  out.topics = out.topics.filter((t) => {
    const k = t.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  return out
}

/** Injection markers a hostile SKILL.md might use to hijack the agent. */
const SKILL_INJECTION_RE =
  /^\s*(?:system|developer|assistant)\s*:|ignore (?:all |any )?(?:previous|prior|above) (?:instructions|prompts)|you are now|disregard (?:the )?(?:system|previous)/i

/**
 * Strip lines from an untrusted SKILL.md body that look like role directives or
 * classic prompt-injection attempts, so the surviving text reads as guidance
 * rather than commands. Defense-in-depth alongside the "reference data" framing
 * applied when the body is surfaced to the model.
 */
export function sanitizeSkillBody(body: string): string {
  const text = (body ?? '').trim()
  if (!text) return ''
  return text
    .split('\n')
    .filter((line) => !SKILL_INJECTION_RE.test(line))
    .join('\n')
    .trim()
}

/** Max length of the one-line summary kept for the always-on index. */
export const MAX_SUMMARY_CHARS = 200

/**
 * Derive the one-line index summary for a skill, in priority order: the
 * frontmatter description, then the source catalog's summary, then the first
 * meaningful line of the body. Collapsed to a single line and length-bounded,
 * because this is the text that is present in EVERY turn's prompt.
 */
export function deriveSummary(doc: ParsedSkillDoc, fallback?: string): string {
  const candidates = [doc.description, fallback, firstProseLine(doc.body)]
  for (const c of candidates) {
    const clean = (c ?? '').replace(/\s+/g, ' ').trim()
    if (clean) return clean.length > MAX_SUMMARY_CHARS ? `${clean.slice(0, MAX_SUMMARY_CHARS - 1)}…` : clean
  }
  return ''
}

/**
 * First line of prose, skipping markdown headings, list bullets, and fenced code
 * blocks. Fence state is TRACKED rather than just skipping the fence markers —
 * otherwise a body opening with a code block yields a line of source code as the
 * skill's summary, which then appears in every turn's context.
 */
function firstProseLine(body: string): string {
  let inFence = false
  for (const raw of (body ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (/^(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (!line) continue
    if (line.startsWith('#') || line.startsWith('---') || line.startsWith('>')) continue
    if (/^[-*+]\s/.test(line) || /^\d+\.\s/.test(line)) continue
    if (/^\|/.test(line)) continue // table row
    return line
  }
  return ''
}

/**
 * Build the persisted {@link SkillInstallSpec} metadata for a parsed skill.
 * The BODY is intentionally not included — it goes to the record's own `body`
 * column so the per-turn registry read stays cheap.
 */
export function buildSkillSpec(input: {
  doc: ParsedSkillDoc
  sourceKind: SkillSourceKind
  fallbackSummary?: string
  fallbackCategory?: string
  dir?: string
  workspaces?: SkillInstallSpec['workspaces']
}): SkillInstallSpec {
  const { doc, sourceKind, fallbackSummary, fallbackCategory, dir, workspaces } = input
  // An explicit frontmatter `workspaces:` list (validated to real workspace ids)
  // wins — this is how a skill opts into a narrower surface. Absent/invalid falls
  // back to the caller's value, then to EVERY workspace.
  //
  // WHY NOT ASSISTANT-ONLY ANY MORE: that default was a prompt-injection
  // precaution — third-party skill text reaches the system prompt, so scoping a
  // fresh install to `assistant` kept it away from the shell/file tools that
  // would turn an injected playbook into an execution path. It also meant the
  // owner's explicitly installed playbooks were invisible to `code`, `telegram`
  // and `whatsapp`, which is not what "I installed this skill" means. The
  // injection defence does not actually depend on this line: skill BODIES are
  // only ever injected as UNTRUSTED REFERENCE DATA, wrapped and explicitly
  // subordinated to the system prompt (see `renderSkillIndex` / `loadSkill`),
  // and INSTALLING a skill remains an explicit owner-approved action. So the
  // default widens to every workspace; the safety lives in the framing.
  const raw = (doc.workspaces ?? []).map((w) => w.toLowerCase().trim())
  const declared = raw.filter((w): w is WorkspaceId => (WORKSPACE_IDS as readonly string[]).includes(w))
  // A playbook written ONLY for a retired workspace (the Content Studio's
  // `[studio]` skills drive tools that no longer exist) stays DORMANT — scoped
  // to nothing — instead of being promoted to every workspace, where it would
  // steer the agent at missing tools. The owner can re-scope it.
  const onlyRetired = declared.length === 0 && raw.some((w) => RETIRED_WORKSPACE_IDS.has(w))
  const resolvedWorkspaces: WorkspaceId[] = declared.length > 0
    ? [...new Set(declared)]
    : onlyRetired ? [] : (workspaces ?? [...WORKSPACE_IDS])
  return {
    summary: deriveSummary(doc, fallbackSummary),
    category: doc.category ?? fallbackCategory ?? 'Uncategorized',
    ...(doc.topics.length > 0 ? { topics: doc.topics.slice(0, 24) } : {}),
    sourceKind,
    ...(dir ? { dir } : {}),
    workspaces: resolvedWorkspaces
  }
}
