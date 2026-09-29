import { createLogger } from '@shared/logger'
import { STYLE_VALUES } from './UserSignals'

const log = createLogger('knowledge:slots')

/**
 * CONTRADICTION HANDLING — what happens when new knowledge disagrees with old.
 *
 * ── What was wrong ───────────────────────────────────────────────────────────
 * The graph handled exactly ONE contradiction, and it handled it by hand.
 * `KnowledgeExtractor` knew that communication style is mutually exclusive, so it
 * looped over `STYLE_VALUES` and invalidated whichever other style was live. Every
 * OTHER mutually-exclusive fact was stored as though it were compatible with its
 * own opposite: the graph would happily hold "prefers dark theme" and "prefers
 * light theme" as two live, equally-confident nodes and pin whichever one ranked
 * higher into the prompt.
 *
 * Two further silent losses sat underneath it:
 *
 *   • `conflict_count` was added to the schema and read by `confidenceFor`, but
 *     NOTHING ever incremented it. A slot that flip-flopped every week scored
 *     exactly as confidently as one asserted once and never contradicted.
 *   • `reinforceNode` merged props with `{ ...prev, ...next }`. When `next`
 *     carried a DIFFERENT value for a key `prev` already had, the old value was
 *     overwritten and gone — no record that the fact had ever said otherwise. The
 *     agent could not answer "what contradicts this?" because the contradiction
 *     had been destroyed on write.
 *
 * ── What this module does ────────────────────────────────────────────────────
 * Declares mutual exclusivity as DATA ({@link SINGLE_VALUED_SLOTS}) instead of
 * control flow, and preserves displaced values instead of dropping them
 * ({@link mergeProps}). The extractor and the repository consult it; adding a new
 * exclusive slot is a one-line registry entry, not another hand-written loop.
 */

/**
 * A prop that behaves as a SINGLE-VALUED slot: at most one of `values` may be
 * live at a time, and asserting one supersedes the others.
 */
export interface SingleValuedSlot {
  /** Stable id, for logs and tests. */
  id: string
  /** Node type the slot lives on. */
  type: string
  /** Prop key whose value says which alternative this node holds. */
  prop: string
  /** The closed set of mutually-exclusive values. */
  values: readonly string[]
}

/**
 * The registry. Keep entries narrow and genuinely exclusive: a wrong entry here
 * DELETES knowledge (it invalidates live nodes), so "these two could both be
 * true" means it does not belong.
 */
export const SINGLE_VALUED_SLOTS: readonly SingleValuedSlot[] = [
  // How the owner wants to be spoken to. "concise" and "detailed" cannot both be
  // the current preference — the newer statement is the one to obey.
  { id: 'communication-style', type: 'fact', prop: 'style', values: STYLE_VALUES }
]

/**
 * The slots a node participates in, given its type and props — i.e. the slots
 * whose `prop` this node actually holds a recognized value for. Returns [] for a
 * node that is not in any exclusive slot (the overwhelming majority).
 */
export function slotsFor(type: string, props: Record<string, unknown> | undefined): SingleValuedSlot[] {
  if (!props) return []
  return SINGLE_VALUED_SLOTS.filter((slot) => {
    if (slot.type !== type) return false
    const held = props[slot.prop]
    return typeof held === 'string' && slot.values.includes(held)
  })
}

/**
 * The values of `slot` that the given node CONTRADICTS — every alternative other
 * than the one it holds. These are the values whose live nodes must be
 * superseded.
 */
export function contradictedValues(slot: SingleValuedSlot, props: Record<string, unknown> | undefined): string[] {
  const held = props?.[slot.prop]
  return slot.values.filter((v) => v !== held)
}

// ── Prop-level supersession ──────────────────────────────────────────────────

/** Where displaced prop values are kept. Underscore-prefixed = internal. */
export const SUPERSEDED_PROP = '_superseded'

/**
 * Props that are COUNTERS, not claims. Displacing `mentions: 3` with `4` is a
 * tick, not a contradiction, and recording every tick would grow the blob without
 * bound while telling the agent nothing.
 */
const VOLATILE_PROPS: ReadonlySet<string> = new Set(['mentions', 'lastSeenAt', 'updatedAt', 'count'])

/** Max distinct keys whose history is tracked on one node. */
const MAX_TRACKED_KEYS = 8
/** Max prior values kept per key (most recent last). */
const MAX_HISTORY_PER_KEY = 3

/**
 * Structural equality good enough for JSON-shaped prop values.
 *
 * Props are always JSON round-tripped (`parseProps` reads a JSON column, writes
 * go back through `JSON.stringify`), so a cycle cannot reach here in practice —
 * but a throw would abort a reinforce, so the impossible case is caught and
 * reported rather than left to take a write path down with it.
 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch (err) {
    log.warn('prop comparison failed; treating values as different', err)
    return false
  }
}

/**
 * Keys that must never be written through a computed property. Props are JSON
 * round-tripped through SQLite, and `JSON.parse('{"__proto__":{}}')` produces a
 * real own property — so `history[key] = value` with such a key would be a
 * PROTOTYPE write rather than a data write. The keys here carry no legitimate
 * meaning as prop names, so refusing them costs nothing.
 */
const UNSAFE_PROP_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** The already-recorded history blob, defensively normalized. */
function priorHistory(prev: Record<string, unknown>): Record<string, unknown[]> {
  const raw = prev[SUPERSEDED_PROP]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.create(null) as Record<string, unknown[]>
  // Null-prototype accumulator: nothing below can reach Object.prototype, so a
  // hostile key is inert rather than merely filtered.
  const out: Record<string, unknown[]> = Object.create(null) as Record<string, unknown[]>
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (UNSAFE_PROP_KEYS.has(k)) continue
    if (Array.isArray(v)) out[k] = v
  }
  return out
}

/**
 * Merge `next` over `prev`, RECORDING every value it displaces under
 * {@link SUPERSEDED_PROP} instead of dropping it.
 *
 * `{ ...prev, ...next }` was last-writer-wins with no audit trail: the graph
 * could not distinguish "this was always the value" from "this changed three
 * times last week", and the agent had no way to answer what contradicted a fact.
 * Keeping a bounded per-key history makes the change visible without letting the
 * blob grow without limit.
 *
 * Bounded on both axes ({@link MAX_TRACKED_KEYS}, {@link MAX_HISTORY_PER_KEY}) so
 * a node reinforced thousands of times cannot inflate its own row. Idempotent: a
 * re-assert of the SAME value displaces nothing, so a background re-mirror does
 * not churn the history (which would also have made every no-op pass look
 * substantive and inflated mention counts).
 */
export function mergeProps(
  prev: Record<string, unknown>,
  next: Record<string, unknown>
): Record<string, unknown> {
  const history = priorHistory(prev)
  let changed = false

  for (const [key, value] of Object.entries(next)) {
    if (key === SUPERSEDED_PROP) continue
    if (UNSAFE_PROP_KEYS.has(key)) continue
    if (VOLATILE_PROPS.has(key)) continue
    // `in` walks the prototype chain, so a prop named after anything on
    // Object.prototype ("toString") would read as pre-existing and be "displaced"
    // against a value that was never stored. Own-property check only.
    if (!Object.prototype.hasOwnProperty.call(prev, key)) continue
    const old = prev[key]
    if (old === undefined || sameValue(old, value)) continue
    // A new key can only start being tracked while there is room; keys ALREADY
    // tracked keep accumulating, so the cap can't silently drop an existing trail.
    const known = Object.prototype.hasOwnProperty.call(history, key)
    if (!known && Object.keys(history).length >= MAX_TRACKED_KEYS) continue
    const trail = history[key] ?? []
    // Don't repeat the immediately-preceding entry (A→B→A→B keeps both, but
    // A→A→B records one A).
    if (trail.length > 0 && sameValue(trail[trail.length - 1], old)) continue
    history[key] = [...trail, old].slice(-MAX_HISTORY_PER_KEY)
    changed = true
  }

  const merged: Record<string, unknown> = { ...prev, ...next }
  const hasHistory = Object.keys(history).length > 0
  if (changed || hasHistory) merged[SUPERSEDED_PROP] = history
  else delete merged[SUPERSEDED_PROP]
  return merged
}

/**
 * How many times this node's props have been contradicted — the count of
 * recorded displacements. Feeds the `conflicted ×N` evidence annotation, so the
 * agent can see that a fact keeps changing its mind.
 */
export function displacedCount(props: Record<string, unknown> | undefined): number {
  if (!props) return 0
  const history = priorHistory(props)
  let n = 0
  for (const trail of Object.values(history)) n += trail.length
  return n
}
