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

  // Required scalar fields ---------------------------------------------------
  if (!isNonEmptyString(o.id)) {
    errors.push({ code: 'missing_field', field: 'id', message: 'id is required and must be a non-empty string' })
  } else if (!ID_PATTERN.test(o.id)) {
    errors.push({ code: 'bad_format', field: 'id', message: `id "${o.id}" must match ${ID_PATTERN.source}` })
  }

  if (!isNonEmptyString(o.answer)) {
    errors.push({ code: 'missing_field', field: 'answer', message: 'answer is required and must be a non-empty string' })
  }

  // Optional collections (unique-id constrained) -----------------------------
  if (o.toolCalls !== undefined) checkIdedList(o.toolCalls, 'toolCalls', ['id', 'name'], errors)
  if (o.citations !== undefined) checkIdedList(o.citations, 'citations', ['id', 'source'], errors)

  // Optional numeric field ---------------------------------------------------
  if (o.steps !== undefined && (typeof o.steps !== 'number' || !Number.isFinite(o.steps) || o.steps < 0)) {
    errors.push({ code: 'bad_type', field: 'steps', message: 'steps must be a finite number >= 0' })
  }

  return { ok: errors.length === 0, errors }
}
