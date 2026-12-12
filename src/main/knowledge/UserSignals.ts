/**
 * Heuristic detection of what the agent should learn ABOUT THE USER from their
 * own words — the JARVIS "remembers everything / adapts to you" layer.
 *
 * These are pure functions (no I/O) so they're cheap to run in the incremental
 * extraction pass and easy to unit-test. They turn a single owner-authored
 * message into two kinds of durable signal:
 *
 *   • PREFERENCE / STRATEGY — an explicit statement of how the user likes to
 *     work ("I use FastAPI", "always use pnpm", "my stack is React + Postgres").
 *     Becomes a `preference` fact the agent can honor on later tasks.
 *   • INTEREST — a recurring subject/technology the user keeps bringing up.
 *     Frequency across messages is what makes it an interest, so the caller
 *     accumulates counts and only the salient ones are kept.
 *
 * Everything derived here is owner-private by construction (it's the owner
 * talking), so it must never surface into a contact's conversation context.
 */

/** A detected explicit preference/working-strategy statement. */
export interface PreferenceSignal {
  /** Short normalized label for the node name, e.g. "uses FastAPI". */
  label: string
  /** The exact snippet that stated it (provenance quote). */
  quote: string
  /** 'preference' (tooling/likes), 'strategy' (how they want work done), or
   *  'style' (how they want to be TALKED TO — feeds the JARVIS voice persona). */
  kind: 'preference' | 'strategy' | 'style'
  /** For `kind:'style'` — the single-valued style slot value (e.g. 'concise'),
   *  so a later, contradicting style can supersede it cleanly. */
  style?: string
}

/**
 * Preference patterns. Each captures the OBJECT of the preference (group 1) and
 * a verb phrase for the label. Ordered most-specific first. Kept deliberately
 * conservative so we don't mine noise out of ordinary conversation.
 */
const PREF_PATTERNS: Array<{ re: RegExp; verb: string; kind: PreferenceSignal['kind'] }> = [
  { re: /\bmy (?:go-?to|preferred|favou?rite|usual)\s+([a-z0-9 +.#/-]{2,40})\b/i, verb: 'prefers', kind: 'preference' },
  { re: /\bmy (?:stack|setup|toolchain|tech stack) is\s+([a-z0-9 +.#/,&-]{2,60})/i, verb: 'stack is', kind: 'preference' },
  { re: /\bi (?:always|usually|normally|typically) (?:use|reach for|go with|prefer)\s+([a-z0-9 +.#/-]{2,40})\b/i, verb: 'usually uses', kind: 'preference' },
  { re: /\bi (?:prefer|favou?r|like to use|love using|work (?:in|with)|code in|write)\s+([a-z0-9 +.#/-]{2,40})\b/i, verb: 'prefers', kind: 'preference' },
  { re: /\bi use\s+([a-z0-9 +.#/-]{2,40})\b/i, verb: 'uses', kind: 'preference' },
  // Working strategies / standing instructions.
  { re: /\b(?:please )?(?:always|by default|from now on|going forward)\s+([a-z0-9 ,'./+#-]{4,70})/i, verb: 'wants: always', kind: 'strategy' },
  { re: /\b(?:please )?never\s+([a-z0-9 ,'./+#-]{4,70})/i, verb: 'wants: never', kind: 'strategy' },
  { re: /\bmake sure (?:to|you)\s+([a-z0-9 ,'./+#-]{4,70})/i, verb: 'wants: make sure to', kind: 'strategy' }
]

/** Words that, when captured as the whole object, are too vague to keep. */
const STOP_OBJECTS = new Set([
  'it', 'this', 'that', 'them', 'the', 'a', 'an', 'one', 'some', 'any',
  'more', 'less', 'sure', 'you', 'me', 'my', 'time', 'stuff', 'things', 'thing'
])

/**
 * Detect explicit preference/strategy statements in one owner message. Returns
 * at most a couple per message (the most specific match wins) to avoid flooding
 * the graph from a single chatty turn.
 */
export function detectPreferences(text: string): PreferenceSignal[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length < 6 || clean.length > 600) return []
  const out: PreferenceSignal[] = []
  const seen = new Set<string>()
  for (const p of PREF_PATTERNS) {
    const m = p.re.exec(clean)
    if (!m || !m[1]) continue
    const object = m[1].replace(/[.,;:!?]+$/, '').trim()
    const key = object.toLowerCase()
    if (object.length < 2 || STOP_OBJECTS.has(key)) continue
    const label = `${p.verb} ${object}`.slice(0, 80)
    if (seen.has(label.toLowerCase())) continue
    seen.add(label.toLowerCase())
    out.push({ label, quote: clean.slice(0, 200), kind: p.kind })
    if (out.length >= 2) break
  }
  return out
}

/**
 * Communication-STYLE patterns — how the user wants to be TALKED TO. Each maps
 * to a single-valued `style` slot so a later contradicting statement supersedes
 * the earlier one (e.g. "be concise" then later "explain in detail"). These
 * feed the JARVIS voice persona so replies adapt to the user, not a fixed tone.
 * Owner-authored by construction → owner-private.
 */
const STYLE_PATTERNS: Array<{ re: RegExp; style: string; label: string }> = [
  { re: /\b(be concise|keep it (?:short|brief)|be brief|be succinct|short answers?|don'?t be verbose|less verbose|no long answers?|tl;?dr)\b/i, style: 'concise', label: 'prefers concise replies' },
  { re: /\b(be detailed|explain in detail|be thorough|give me (?:the )?details|be verbose|elaborate|step[- ]by[- ]step)\b/i, style: 'detailed', label: 'prefers detailed explanations' },
  { re: /\b(no small ?talk|skip the pleasantries|get to the point|no fluff|cut the chit[- ]?chat|no preamble)\b/i, style: 'no_smalltalk', label: 'wants no small talk — get to the point' },
  { re: /\b(be direct|be blunt|be honest with me|don'?t sugar[- ]?coat|straight up)\b/i, style: 'direct', label: 'prefers direct, blunt answers' },
  { re: /\b(be casual|talk casually|be informal|be friendly|less formal|be chill)\b/i, style: 'casual', label: 'prefers a casual, friendly tone' },
  { re: /\b(be formal|be professional|more formal|keep it professional)\b/i, style: 'formal', label: 'prefers a formal, professional tone' }
]

/** All single-valued style slot values (for supersession of the prior style). */
export const STYLE_VALUES: readonly string[] = STYLE_PATTERNS.map((p) => p.style)

/**
 * Detect how the user wants to be spoken to. Single most-specific match wins per
 * message (styles are single-valued). Returns `PreferenceSignal[]` with
 * `kind:'style'` and a `style` slot value for supersession.
 */
export function detectStyle(text: string): PreferenceSignal[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length < 4 || clean.length > 600) return []
  for (const p of STYLE_PATTERNS) {
    if (p.re.test(clean)) {
      return [{ label: p.label, quote: clean.slice(0, 200), kind: 'style', style: p.style }]
    }
  }
  return []
}

/**
 * Decision statements — what the AGENT concluded or committed to ("I decided to
 * use X because…", "going with Y", "the approach is Z"). Each maps to a
 * `decision` node hanging off the session, so later recall can answer "what did
 * we decide about X". Kept conservative like the preference patterns: a cue
 * verb plus real content after it, so bare "decided" mentions don't mine noise.
 */
const DECISION_PATTERNS: RegExp[] = [
  /\b(?:i |we )?(?:decided|deciding|chose|chosen|going with|opted for|settled on|switch(?:ed|ing) to)\b([^.!?\n]{8,160})/i,
  /\bthe approach (?:is|will be)\b([^.!?\n]{8,160})/i
]

const DECISION_PATTERNS_GLOBAL: RegExp[] = DECISION_PATTERNS.map((re) => new RegExp(re.source, `${re.flags}g`))

/** A detected agent decision statement (label + provenance quote). */
export interface DecisionSignal {
  /** Short label for the node name, e.g. "decided to use HS256". */
  label: string
  /** The exact sentence that stated it (provenance quote). */
  quote: string
}

/**
 * Detect agent decision statements in one assistant message. Returns at most 2
 * per message so a long summary doesn't flood the graph. Skips secrets (same
 * rule as preferences) — decided values can carry credentials.
 */
export function detectDecisions(text: string): DecisionSignal[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length < 12 || clean.length > 4000) return []
  const out: DecisionSignal[] = []
  const seen = new Set<string>()
  for (const g of DECISION_PATTERNS_GLOBAL) {
    // Global scan per pattern: several decisions can live in one message.
    g.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = g.exec(clean)) !== null) {
      const object = (m[1] ?? '').replace(/[.,;:!?]+$/, '').trim()
      if (object.length < 8) continue
      const label = `decided: ${object}`.slice(0, 80)
      const key = label.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ label, quote: clean.slice(Math.max(0, (m.index ?? 0) - 40), (m.index ?? 0) + 200).trim().slice(0, 200) })
      if (out.length >= 2) return out
    }
  }
  return out
}

/**
 * Curated interest vocabulary — technologies, domains and activities worth
 * tracking as recurring interests. Matched case-insensitively as whole words.
 * Kept curated (not "any noun") so counts are meaningful, not noise.
 */
export const INTEREST_TERMS: readonly string[] = [
  // languages
  'python', 'typescript', 'javascript', 'rust', 'go', 'golang', 'java', 'kotlin', 'swift', 'c++', 'c#', 'ruby', 'php', 'sql',
  // web / frameworks
  'react', 'next.js', 'nextjs', 'vue', 'svelte', 'angular', 'node', 'node.js', 'express', 'fastapi', 'django', 'flask', 'rails', 'electron', 'tailwind',
  // data / ai
  'machine learning', 'deep learning', 'llm', 'llms', 'ai', 'neural network', 'pytorch', 'tensorflow', 'pandas', 'numpy', 'rag', 'embeddings', 'vector database',
  // infra / devops
  'docker', 'kubernetes', 'k8s', 'aws', 'gcp', 'azure', 'terraform', 'ci/cd', 'postgres', 'postgresql', 'sqlite', 'redis', 'mongodb', 'graphql',
  // domains
  'security', 'cryptography', 'blockchain', 'web3', 'game development', 'mobile', 'ios', 'android', 'devops', 'automation', 'scraping', 'trading', 'design', 'ui', 'ux'
]

// Precompiled word-boundary matchers for each interest term.
const INTEREST_MATCHERS: Array<{ term: string; re: RegExp }> = INTEREST_TERMS.map((term) => ({
  term,
  // Escape regex-special chars in the term, then bound it so "go" doesn't hit
  // "google". `\b` doesn't work around "+"/"#", so those anchor on non-word.
  re: new RegExp(`(?:^|[^a-z0-9+#.])${escapeRegex(term)}(?![a-z0-9])`, 'i')
}))

/** Count which curated interest terms appear in a message (each once). */
export function detectInterests(text: string): string[] {
  const clean = ` ${text.toLowerCase()} `
  const hits: string[] = []
  for (const { term, re } of INTEREST_MATCHERS) {
    if (re.test(clean)) hits.push(term)
  }
  return hits
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Normalize an interest term to a display label ("nextjs" → "Next.js"). */
export function interestLabel(term: string): string {
  const map: Record<string, string> = {
    nextjs: 'Next.js',
    'next.js': 'Next.js',
    'node.js': 'Node.js',
    golang: 'Go',
    k8s: 'Kubernetes',
    llm: 'LLMs',
    llms: 'LLMs',
    ai: 'AI',
    ui: 'UI',
    ux: 'UX',
    'ci/cd': 'CI/CD'
  }
  if (map[term]) return map[term]
  return term.replace(/\b\w/g, (c) => c.toUpperCase())
}
