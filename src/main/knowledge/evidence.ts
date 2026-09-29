import type { KgNode, KgSource } from '@shared/ipc'
import { displacedCount } from './slots'

/**
 * EVIDENCE PRESENTATION — turning what the knowledge graph already stores into
 * something the model can actually reason about.
 *
 * ── The problem this solves ──────────────────────────────────────────────────
 * The graph has recorded confidence, mention counts, timestamps and full
 * provenance (`kg_node_sources`: which tool call, which file, which message,
 * with a verbatim quote) since it was built. None of it ever reached the model:
 * `search_knowledge` rendered `[type] name — summary (id)` and stopped. So the
 * agent could recall a fact but could not weigh it, date it, or cite it — and
 * therefore could not do the one thing that makes recall safe:
 *
 *     "I know Codexa uses BrowserOS, but that came from a config file I read
 *      three weeks ago. Let me re-check before acting on it."
 *
 * This module is the read-side fix. It is PURE (no I/O, no DB, no clock beyond
 * an injected `now`) so it is exhaustively unit-testable, and it renders ONLY
 * signals that carry information — a default value is omitted rather than
 * spending tokens to say "nothing to see here".
 *
 * ── Honesty constraints (deliberate, do not "improve" without reading) ───────
 *  1. There is NO `verified_at` column yet. `updatedAt` is the only timestamp
 *     available, and it is POLLUTED: the idle extractor refreshes it on every
 *     pass even for a byte-identical re-mirror. So this module says "updated",
 *     never "verified" — claiming verification from a field that does not track
 *     it would be exactly the false confidence the fabric is meant to remove.
 *     A later phase adds a real `verified_at` and this label becomes accurate.
 *  2. Staleness here is PRESENTATIONAL. It flags a fact as probably-rotten so
 *     the agent can choose to re-check; it does NOT modify the stored
 *     confidence. Confidence decay is a write-side change with a schema
 *     migration, and is deliberately out of scope here.
 */

// ── Source tiers ─────────────────────────────────────────────────────────────

/**
 * How directly a source establishes a fact. This is the basis of any real
 * confidence model: ten casual mentions in chat must never outrank one direct
 * file read, so the tier is taken as a MAX across a node's sources rather than
 * summed.
 *
 * Tier 0 — the agent OBSERVED it (a real tool call, a real project path).
 * Tier 1 — the OWNER asserted it (identity, a durable memory, a manual entry).
 * Tier 2 — INFERRED from conversation; may be casual, hypothetical, or stale.
 * Tier 3 — a THIRD PARTY asserted it (a WhatsApp contact); never owner-verified.
 */
export interface SourceTier {
  tier: 0 | 1 | 2 | 3
  /** Trust weight in [0,1] — consumed by the write-side confidence model. */
  weight: number
  /** Short human label rendered to the model. */
  label: string
}

const TIERS: Record<KgSource['sourceKind'], SourceTier> = {
  tool_call: { tier: 0, weight: 1.0, label: 'observed' },
  project: { tier: 0, weight: 1.0, label: 'observed' },
  owner: { tier: 1, weight: 0.95, label: 'owner-stated' },
  memory: { tier: 1, weight: 0.95, label: 'owner-stated' },
  manual: { tier: 1, weight: 0.95, label: 'owner-stated' },
  message: { tier: 2, weight: 0.6, label: 'from chat' },
  session: { tier: 2, weight: 0.6, label: 'from chat' },
  summary: { tier: 2, weight: 0.6, label: 'from chat' },
  contact: { tier: 3, weight: 0.4, label: 'contact-stated' }
}

/** Fallback for an unrecognized kind: treated as conversational, never trusted
 *  as observation. Fails toward LESS confidence, which is the safe direction. */
const UNKNOWN_TIER: SourceTier = { tier: 2, weight: 0.6, label: 'unverified' }

export function sourceTierOf(kind: string): SourceTier {
  return TIERS[kind as KgSource['sourceKind']] ?? UNKNOWN_TIER
}

/** The STRONGEST tier among a node's sources (lowest tier number wins), or null
 *  when provenance is unavailable. */
export function bestTier(sources: readonly KgSource[]): SourceTier | null {
  let best: SourceTier | null = null
  for (const s of sources) {
    const t = sourceTierOf(s.sourceKind)
    if (!best || t.tier < best.tier) best = t
  }
  return best
}

// ── Staleness ────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000

/**
 * Half-life in DAYS by node type — how fast this class of fact rots.
 *
 * A configuration value (an endpoint, a path, a tool invocation) is the fastest-
 * rotting thing in the graph and the most dangerous to act on blind, so it gets
 * the shortest life. A recorded DECISION never rots: it stays true as a
 * historical fact even after it is superseded (supersession is tracked
 * separately by `invalidated_at`, not by decay).
 */
const HALF_LIFE_DAYS: Record<string, number> = {
  file: 14,
  url: 14,
  tool: 14,
  project: 60,
  topic: 90,
  fact: 180,
  person: 365,
  organization: 365,
  event: 365
}

/** Types that never go stale (a historical record is not "out of date"). */
const NEVER_STALE: ReadonlySet<string> = new Set(['decision'])

/** Default half-life for an unrecognized type — the conservative middle. */
const DEFAULT_HALF_LIFE_DAYS = 90

export function halfLifeDaysFor(node: Pick<KgNode, 'type' | 'props'>): number | null {
  // An explicit per-item shelf life wins over the type default. This exists so
  // NON-graph recall candidates (a task episode, a saved recipe) can be scored by
  // the same decay curve as graph nodes without having to masquerade as a node
  // type whose half-life happens to be close — `event: 365` would treat a
  // three-month-old task record as fresh. Only a positive finite number is
  // honored; anything else falls through to the type default.
  const explicit = node.props?.halfLifeDays
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit
  if (NEVER_STALE.has(node.type)) return null
  // A learned preference / interest describes how the owner LIKES to work: stable
  // over months, and re-asserted rarely, so it must not be flagged stale on the
  // cadence of a config value.
  if (node.props?.userPattern === true || node.props?.interest === true) return 180
  return HALF_LIFE_DAYS[node.type] ?? DEFAULT_HALF_LIFE_DAYS
}

export interface Staleness {
  ageDays: number
  halfLifeDays: number | null
  /** True when the fact is older than its half-life (probably worth re-checking). */
  stale: boolean
  /** True when the age came from a real `verified_at`, not the `updated_at` proxy. */
  fromVerification: boolean
}

/**
 * Age + staleness for a node.
 *
 * Prefers `verifiedAt` — the last time the fact was actually CONFIRMED against a
 * source — and falls back to `updatedAt` when it is absent (a row written before
 * the evidence migration, or a store that does not track it). The fallback is a
 * WEAK proxy: `updated_at` is refreshed by every idle re-mirror, so it cannot
 * distinguish "re-verified" from "touched". `fromVerification` reports which one
 * was used, so the renderer can label it honestly instead of implying a
 * verification that never happened.
 */
export function stalenessOf(
  node: Pick<KgNode, 'type' | 'props' | 'updatedAt'> & { verifiedAt?: number },
  now = Date.now()
): Staleness {
  const fromVerification = typeof node.verifiedAt === 'number' && node.verifiedAt > 0
  const stamp = fromVerification ? (node.verifiedAt as number) : node.updatedAt
  const ageDays = Math.max(0, (now - stamp) / DAY_MS)
  const halfLifeDays = halfLifeDaysFor(node)
  return { ageDays, halfLifeDays, stale: halfLifeDays !== null && ageDays > halfLifeDays, fromVerification }
}

// ── Rendering ────────────────────────────────────────────────────────────────

/** Confidence at or above this is the uninformative default — not worth tokens. */
const CONFIDENCE_NOISE_FLOOR = 0.95

/** Compact whole-day age: `3d`, `18d`, `4mo`, `2y`. Years matter because a row
 *  with a missing/zero timestamp would otherwise render as `675mo`. */
function humanAge(days: number): string {
  const d = Math.round(days)
  if (d < 1) return 'today'
  if (d < 60) return `${d}d`
  if (d < 730) return `${Math.round(d / 30)}mo`
  return `${Math.round(d / 365)}y`
}

/**
 * The evidence annotations for one node, as `key value` fragments — ONLY the
 * ones that carry signal:
 *   • `conf 0.65`  — omitted when confidence is at/above the default (≥0.95),
 *                    because "conf 1.00" on every row is pure token cost.
 *   • `stale 18d`  — the fact has outlived its half-life; re-check before acting.
 *   • `18d`        — plain age, when NOT stale but no longer fresh (>7d).
 *   • `×4`         — corroboration, when the entity was seen more than once.
 * Returns [] for a fresh, confident, single-mention node — which renders exactly
 * as it did before this module existed.
 */
export function evidenceParts(
  // Accepts anything carrying the evidence fields rather than a whole `KgNode`,
  // so NON-graph recall candidates (episodes, recipes, profile entries) render
  // their age / staleness / corroboration through the SAME code path as graph
  // nodes. Two renderers would drift, and the drift would be invisible.
  node: Pick<KgNode, 'type' | 'props' | 'updatedAt' | 'confidence' | 'mentionCount'> & {
    verifiedAt?: number
    conflictCount?: number
  },
  now = Date.now()
): string[] {
  const parts: string[] = []
  if (Number.isFinite(node.confidence) && node.confidence < CONFIDENCE_NOISE_FLOOR) {
    parts.push(`conf ${node.confidence.toFixed(2)}`)
  }
  const { ageDays, stale, fromVerification } = stalenessOf(node, now)
  // Label the age by what it actually measures: `verified 3d` is a real
  // confirmation, plain `3d` is only "last touched". Overstating the second as
  // the first is the false confidence this module exists to prevent.
  if (stale) parts.push(`stale ${humanAge(ageDays)}`)
  else if (ageDays > 7) parts.push(fromVerification ? `verified ${humanAge(ageDays)}` : humanAge(ageDays))
  if (node.mentionCount > 1) parts.push(`\u00d7${node.mentionCount}`)
  // "WHAT CONTRADICTS IT?" — a fact whose value has been displaced before is a
  // fact that changes its mind, and the agent should weigh it accordingly. Both
  // signals are counted: slot-level supersession (`conflict_count`, bumped when a
  // mutually-exclusive node replaced another) and prop-level displacement (the
  // bounded `_superseded` trail). Silent before this: the contradiction was either
  // never counted or destroyed on write.
  const conflicts = Math.max(node.conflictCount ?? 0, displacedCount(node.props))
  if (conflicts > 0) parts.push(`conflicted \u00d7${conflicts}`)
  return parts
}

/**
 * One provenance line for a node: where the belief actually came from.
 *
 * Groups sources by tier label and names the strongest few refs, so the model
 * can tell "I read this in a file" from "someone mentioned it in a chat". Empty
 * string when provenance is unavailable — notably on EXTERNAL surfaces, where
 * `KnowledgeService.node()` deliberately returns no sources (the quotes cite the
 * owner's own conversations and must never cross a surface boundary).
 */
export function renderProvenance(sources: readonly KgSource[], maxRefs = 3): string {
  if (sources.length === 0) return ''
  // Strongest tier first, then most recent — the ref most worth citing leads.
  const ordered = [...sources].sort((a, b) => {
    const ta = sourceTierOf(a.sourceKind).tier
    const tb = sourceTierOf(b.sourceKind).tier
    return ta !== tb ? ta - tb : b.createdAt - a.createdAt
  })
  const seen = new Set<string>()
  const refs: string[] = []
  for (const s of ordered) {
    if (refs.length >= maxRefs) break
    const tier = sourceTierOf(s.sourceKind)
    // `quote` on a tool_call row holds the concrete artifact (the file path /
    // url), which is far more useful as a citation than the tool's name.
    const ref = (s.sourceKind === 'tool_call' && s.quote ? s.quote : s.sourceRef).trim()
    if (!ref) continue
    const key = `${tier.label}|${ref}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(`${ref} (${tier.label})`)
  }
  if (refs.length === 0) return ''
  const more = sources.length > refs.length ? ` +${sources.length - refs.length} more` : ''
  return `evidence: ${refs.join(' · ')}${more}`
}

// ── Confidence derivation (write side) ───────────────────────────────────────

/**
 * Corroboration multiplier from the number of DISTINCT corroborating sources.
 *
 * Logarithmic on purpose. The idle extractor re-mirrors unchanged entities on
 * every pass, so any linear count would let uptime masquerade as evidence — the
 * exact failure that already flattened `mention_count` into noise. `1 + 0.15·ln(n)`
 * means the second source is worth a real bump and the twentieth is worth almost
 * nothing, which matches how corroboration actually works.
 */
export function corroboration(evidenceCount: number): number {
  const n = Math.max(1, Math.floor(evidenceCount || 1))
  return 1 + 0.15 * Math.log(n)
}

/** Confidence is never allowed to reach 0 — an unverified fact is weak, not false. */
const MIN_CONFIDENCE = 0.05

export interface ConfidenceInput {
  /** Strongest source tier weight in [0,1] (see {@link bestTier}). */
  tierWeight: number
  /** Distinct corroborating sources. */
  evidenceCount: number
  /** Recency factor in [0,1] from {@link recencyFactor}. */
  recency: number
  /** How many times this slot has flip-flopped (0 = stable). */
  conflictCount?: number
}

/**
 * Derive confidence from EVIDENCE rather than storing a hand-picked literal.
 *
 *     confidence = tierWeight · corroboration · recency · (1 − 0.25·conflictRatio)
 *
 * The tier is taken as a MAX (not a sum) by the caller, so ten casual mentions
 * cannot outrank one direct file read. Recency multiplies rather than subtracts,
 * so a stale fact decays toward — but never reaches — zero: it stays recallable
 * as a lead, which is the whole point of surfacing staleness instead of deleting.
 *
 * Pure and clamped to [MIN_CONFIDENCE, 1].
 */
export function deriveConfidence(input: ConfidenceInput): number {
  const conflicts = Math.max(0, input.conflictCount ?? 0)
  // Saturating penalty: the first flip-flop matters most, and repeated churn must
  // not drive confidence negative.
  const conflictPenalty = 1 - 0.25 * (conflicts / (conflicts + 1))
  const raw = input.tierWeight * corroboration(input.evidenceCount) * input.recency * conflictPenalty
  return Math.min(1, Math.max(MIN_CONFIDENCE, raw))
}

/**
 * Exponential recency factor in [0,1] from a half-life: 1.0 when just verified,
 * 0.5 at exactly one half-life, approaching 0 as it ages. `halfLifeDays === null`
 * means the fact does not rot (a recorded decision), so it stays at 1.0.
 */
export function recencyFactor(ageDays: number, halfLifeDays: number | null): number {
  if (halfLifeDays === null) return 1
  if (!(halfLifeDays > 0)) return 1
  const age = Math.max(0, ageDays)
  return Math.pow(0.5, age / halfLifeDays)
}

/**
 * Whole-node confidence: combine the node's own class (for its half-life) with
 * its provenance, verification time and instability.
 *
 * Called on the VERIFICATION path (`KnowledgeService.verify`), which is where a
 * fact's confidence is genuinely re-derived from evidence. Extraction-time writes
 * still set confidence from the extractor's own per-signal constants; routing
 * those through here too would be the next consolidation, and is deliberately not
 * claimed to be done.
 */
export function confidenceFor(
  node: Pick<KgNode, 'type' | 'props'> & { verifiedAt?: number; evidenceCount?: number; conflictCount?: number },
  sources: readonly KgSource[],
  now = Date.now()
): number {
  const tier = bestTier(sources)
  // No provenance at all ⇒ fall back to the conversational tier rather than
  // assuming observation. Fails toward less confidence, which is the safe way.
  const tierWeight = tier?.weight ?? UNKNOWN_TIER.weight
  const halfLife = halfLifeDaysFor(node)
  const verifiedAt = node.verifiedAt ?? now
  const ageDays = Math.max(0, (now - verifiedAt) / DAY_MS)
  return deriveConfidence({
    tierWeight,
    evidenceCount: node.evidenceCount ?? sources.length,
    recency: recencyFactor(ageDays, halfLife),
    conflictCount: node.conflictCount
  })
}
