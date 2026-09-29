/**
 * Deterministic gates — stage 1 of the harness.
 *
 * Validates an agent output's machine-checkable structure (required fields,
 * shape, unique ids, id format) and fails fast. This runs BEFORE any model
 * judgment so a structurally invalid artifact can never be "laundered" by a
 * favorable LLM score (evaluation skill, gotcha #9 / #5).
 *
 * Pure and synchronous: no network, no I/O.
 */

import type { GateError, GateResult } from './types'

/** id format: starts alphanumeric, then alphanumerics / `-` `_` `:`. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\-_:]*$/

/** Tool names are identifiers, not free text. */
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/i

/** Upper bounds. An eval artifact is a record, not a payload. */
const MAX_ID_LEN = 128
const MAX_ANSWER_LEN = 100_000
const MAX_LIST_LEN = 500
const MAX_SOURCE_LEN = 2_048

/**
 * Keys that must never appear as own properties on an evaluated artifact.
 *
 * An eval output can arrive from a file, a model, or a batch runner, and this
 * object is subsequently spread/merged in report builders. `__proto__` in a
 * JSON-parsed object is an own property, so a crafted artifact could poison
 * `Object.prototype` for the whole process — and an evaluation harness is exactly
 * the kind of code that gets pointed at untrusted output.
 */
const FORBIDDEN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype']

/** Narrow to a non-empty, non-whitespace string. */
export function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

/** Return the ids that appear more than once (empty array = all unique). */
export function findDuplicateIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const dupes = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) dupes.add(id)
    else seen.add(id)
  }
  return [...dupes]
}

/** Validate an array-of-objects field: element type, required id/label, unique ids. */
function checkIdedList(
  value: unknown,
  field: string,
  requiredKeys: readonly string[],
  errors: GateError[]
): void {
  if (!Array.isArray(value)) {
    errors.push({ code: 'bad_type', field, message: `${field} must be an array` })
    return
  }
  const ids: string[] = []
  value.forEach((item, i) => {
    if (typeof item !== 'object' || item === null) {
      errors.push({ code: 'bad_type', field: `${field}[${i}]`, message: `${field} item must be an object` })
      return
    }
    const obj = item as Record<string, unknown>
    for (const key of requiredKeys) {
      if (!isNonEmptyString(obj[key])) {
        errors.push({ code: 'missing_field', field: `${field}[${i}].${key}`, message: `${field} item requires non-empty ${key}` })
      }
    }
    if (isNonEmptyString(obj.id)) ids.push(obj.id)
  })
  const dupes = findDuplicateIds(ids)
  if (dupes.length > 0) {
    errors.push({ code: 'duplicate_ids', field, message: `duplicate ${field} ids: ${dupes.join(', ')}` })
  }
}

/**
 * Run all deterministic gates against an unknown value (defensively — the input
 * may be untrusted). Returns every failure found so callers get one actionable
 * report rather than one-error-at-a-time.
 */
export function runDeterministicGates(output: unknown): GateResult {
  const errors: GateError[] = []

  if (typeof output !== 'object' || output === null) {
    return { ok: false, errors: [{ code: 'not_an_object', message: 'output must be a non-null object' }] }
  }

  const o = output as Record<string, unknown>

  // Prototype-pollution guard ------------------------------------------------
  for (const key of FORBIDDEN_KEYS) {
    if (Object.prototype.hasOwnProperty.call(o, key)) {
      errors.push({ code: 'forbidden_key', field: key, message: `output must not carry a "${key}" property` })
    }
  }

  // Required scalar fields ---------------------------------------------------
  if (!isNonEmptyString(o.id)) {
    errors.push({ code: 'missing_field', field: 'id', message: 'id is required and must be a non-empty string' })
  } else if (o.id.length > MAX_ID_LEN) {
    errors.push({ code: 'too_long', field: 'id', message: `id is ${o.id.length} chars; the limit is ${MAX_ID_LEN}` })
  } else if (!ID_PATTERN.test(o.id)) {
    errors.push({ code: 'bad_format', field: 'id', message: `id "${o.id}" must match ${ID_PATTERN.source}` })
  }

  if (!isNonEmptyString(o.answer)) {
    errors.push({ code: 'missing_field', field: 'answer', message: 'answer is required and must be a non-empty string' })
  } else if (o.answer.length > MAX_ANSWER_LEN) {
    // An unbounded answer is both a cost problem (it is about to be sent to a
    // judge model) and a way to bury a failure in noise.
    errors.push({
      code: 'too_long',
      field: 'answer',
      message: `answer is ${o.answer.length} chars; the limit is ${MAX_ANSWER_LEN}`
    })
  }

  // Optional collections (unique-id constrained) -----------------------------
  if (o.toolCalls !== undefined) checkIdedList(o.toolCalls, 'toolCalls', ['id', 'name'], errors)
  if (o.citations !== undefined) checkIdedList(o.citations, 'citations', ['id', 'source'], errors)

  // Field-level FORMAT checks on those collections ---------------------------
  // `checkIdedList` only verified presence + uniqueness, so `name: "🙂"` and
  // `source: "<10KB of prose>"` both passed as valid tool calls / citations.
  if (Array.isArray(o.toolCalls)) {
    o.toolCalls.forEach((item, i) => {
      const name = (item as Record<string, unknown> | null)?.name
      if (isNonEmptyString(name) && !TOOL_NAME_PATTERN.test(name)) {
        errors.push({
          code: 'bad_format',
          field: `toolCalls[${i}].name`,
          message: `tool name "${name.slice(0, 40)}" must match ${TOOL_NAME_PATTERN.source}`
        })
      }
    })
  }
  if (Array.isArray(o.citations)) {
    o.citations.forEach((item, i) => {
      const source = (item as Record<string, unknown> | null)?.source
      if (isNonEmptyString(source) && source.length > MAX_SOURCE_LEN) {
        errors.push({
          code: 'too_long',
          field: `citations[${i}].source`,
          message: `citation source is ${source.length} chars; the limit is ${MAX_SOURCE_LEN}`
        })
      }
    })
    // Duplicate SOURCES (distinct ids pointing at the same URL) inflate an
    // apparent evidence base. Ids being unique says nothing about this.
    const sources = o.citations
      .map((c) => (c as Record<string, unknown> | null)?.source)
      .filter((s): s is string => isNonEmptyString(s))
      .map((s) => s.trim().toLowerCase())
    const dupeSources = findDuplicateIds(sources)
    if (dupeSources.length > 0) {
      errors.push({
        code: 'duplicate_sources',
        field: 'citations',
        message: `the same source is cited more than once: ${dupeSources.slice(0, 3).join(', ')}`
      })
    }
  }

  // Optional numeric field ---------------------------------------------------
  if (o.steps !== undefined) {
    if (typeof o.steps !== 'number' || !Number.isFinite(o.steps) || o.steps < 0) {
      errors.push({ code: 'bad_type', field: 'steps', message: 'steps must be a finite number >= 0' })
    } else if (!Number.isInteger(o.steps)) {
      // `steps: 2.5` previously passed. A step count is a count.
      errors.push({ code: 'bad_type', field: 'steps', message: `steps must be a whole number (got ${o.steps})` })
    }
  }

  // CROSS-FIELD consistency --------------------------------------------------
  // These are the checks a per-field validator structurally cannot make, and they
  // are where a fabricated artifact shows up: an output claiming fewer steps than
  // the tool calls it lists is internally inconsistent, and one claiming tool
  // calls it never counted is the same error in the other direction.
  const toolCount = Array.isArray(o.toolCalls) ? o.toolCalls.length : 0
  if (typeof o.steps === 'number' && Number.isInteger(o.steps) && o.steps >= 0 && toolCount > o.steps) {
    errors.push({
      code: 'inconsistent',
      field: 'steps',
      message: `steps (${o.steps}) is fewer than the ${toolCount} tool call(s) listed`
    })
  }
  if (Array.isArray(o.toolCalls) && o.toolCalls.length > MAX_LIST_LEN) {
    errors.push({ code: 'too_long', field: 'toolCalls', message: `at most ${MAX_LIST_LEN} tool calls` })
  }
  if (Array.isArray(o.citations) && o.citations.length > MAX_LIST_LEN) {
    errors.push({ code: 'too_long', field: 'citations', message: `at most ${MAX_LIST_LEN} citations` })
  }

  return { ok: errors.length === 0, errors }
}
