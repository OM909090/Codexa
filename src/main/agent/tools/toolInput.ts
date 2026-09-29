/**
 * Fail-CLOSED readers for tool arguments.
 *
 * `argShapes.ts` is deliberately TOLERANT: it repairs the shapes models get
 * wrong (a JSON string where an array was declared) so a recoverable mistake
 * does not bounce back as a validation error. That is the right default for
 * *content* arguments.
 *
 * It is the wrong default for arguments that select a SCOPE or a PERMISSION,
 * and that distinction was missing. `RecallTools.parseStores` is the worked
 * example: it split on commas without trying JSON first, so the very common
 * `stores: '["knowledge"]'` produced `['"knowledge"]']`, matched no known store,
 * and returned `undefined` — which its caller reads as "no restriction, search
 * every tier". A malformed narrowing argument silently WIDENED the query.
 *
 * The rule this module enforces: when an argument was SUPPLIED but cannot be
 * understood, that is an error the model must see — never a default. When it was
 * genuinely omitted, the caller's documented default applies.
 *
 * Every reader returns a discriminated result so the call site cannot forget to
 * handle the failure (an `if (!r.ok) return r.error` is one line and TypeScript
 * makes it mandatory to touch `r.value`).
 */

import { logEvent } from '@shared/logger'

/** Outcome of reading one argument. `absent` distinguishes omitted from invalid. */
export type ArgResult<T> =
  | { ok: true; value: T; absent: boolean }
  | { ok: false; error: string }

const ok = <T>(value: T, absent = false): ArgResult<T> => ({ ok: true, value, absent })
const bad = (error: string): ArgResult<never> => ({ ok: false, error })

/** Was this argument supplied at all? `null` counts as absent. */
function supplied(raw: unknown): boolean {
  return raw !== undefined && raw !== null && raw !== ''
}

/**
 * Read an argument declared as a list of enum members, e.g. `stores`, `kinds`,
 * `scopes`. Accepts a real array, a JSON-encoded array, or a comma-separated
 * string — but ONLY yields members of `allowed`.
 *
 * Fails when the argument was supplied and produced zero valid members, or when
 * it contains a value outside `allowed`. The error names the offending value and
 * the legal set, because a model that gets "invalid" with no vocabulary just
 * guesses again.
 */
export function readEnumList<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  label: string,
  max = 32
): ArgResult<T[] | undefined> {
  if (!supplied(raw)) return ok(undefined, true)

  let items: unknown[]
  if (Array.isArray(raw)) {
    items = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      // JSON FIRST. This is the ordering bug: a JSON array split on commas
      // leaves quotes and brackets glued to the members, so nothing matches.
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (!Array.isArray(parsed)) return bad(`${label} must be an array of ${allowed.join(' | ')}.`)
        items = parsed
      } catch (err) {
        // The parse failure detail is not useful to the model (it already gets a
        // precise instruction below) but it IS useful in the trace when a provider
        // starts double-encoding arguments.
        logEvent('tools', 'arg_json_unparseable', { label, error: err instanceof Error ? err.message : String(err) })
        return bad(`${label} looked like JSON but could not be parsed. Send a real array of ${allowed.join(' | ')}.`)
      }
    } else {
      items = trimmed.split(',')
    }
  } else {
    return bad(`${label} must be an array of ${allowed.join(' | ')}.`)
  }

  if (items.length > max) return bad(`${label} accepts at most ${max} entries (got ${items.length}).`)

  const out: T[] = []
  for (const item of items) {
    const s = String(item).trim().toLowerCase()
    if (!s) continue
    const hit = allowed.find((a) => a.toLowerCase() === s)
    if (!hit) return bad(`${label}: "${s}" is not one of ${allowed.join(' | ')}.`)
    if (!out.includes(hit)) out.push(hit)
  }
  if (out.length === 0) return bad(`${label} was supplied but empty. Omit it to accept the default, or name at least one of ${allowed.join(' | ')}.`)
  return ok(out)
}

/** Read a single enum member. Fails on an unrecognized supplied value. */
export function readEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  label: string
): ArgResult<T | undefined> {
  if (!supplied(raw)) return ok(undefined, true)
  if (typeof raw !== 'string') return bad(`${label} must be one of ${allowed.join(' | ')}.`)
  const s = raw.trim().toLowerCase()
  const hit = allowed.find((a) => a.toLowerCase() === s)
  return hit ? ok(hit) : bad(`${label}: "${raw}" is not one of ${allowed.join(' | ')}.`)
}

/**
 * Read a required string with an explicit maximum length.
 *
 * Silent truncation is refused on purpose: a tool that quietly cuts a 3 MB
 * `content` to 200 kB reports success for a file it did not fully write, and the
 * model has no way to learn that. The cap is stated in the error so the model
 * can chunk.
 */
export function readString(
  raw: unknown,
  label: string,
  opts: { max: number; min?: number; required?: boolean }
): ArgResult<string | undefined> {
  const { max, min = 0, required = true } = opts
  if (!supplied(raw)) {
    return required ? bad(`${label} is required.`) : ok(undefined, true)
  }
  if (typeof raw !== 'string') return bad(`${label} must be a string.`)
  if (raw.length > max) {
    return bad(`${label} is ${raw.length} characters; the limit is ${max}. Split the work into smaller calls.`)
  }
  if (raw.length < min) return bad(`${label} must be at least ${min} characters.`)
  return ok(raw)
}

/**
 * Read a bounded integer. Out-of-range is an ERROR rather than a clamp, so a
 * caller asking for 100000 rows learns the ceiling instead of receiving 200 and
 * assuming that was everything.
 */
export function readInt(
  raw: unknown,
  label: string,
  opts: { min: number; max: number; required?: boolean }
): ArgResult<number | undefined> {
  const { min, max, required = false } = opts
  if (!supplied(raw)) {
    return required ? bad(`${label} is required.`) : ok(undefined, true)
  }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n)) return bad(`${label} must be a number between ${min} and ${max}.`)
  const i = Math.trunc(n)
  if (i !== n) return bad(`${label} must be a whole number (got ${n}).`)
  if (i < min || i > max) return bad(`${label} must be between ${min} and ${max} (got ${i}).`)
  return ok(i)
}

/** Read a boolean, accepting the `'true'`/`'false'` strings models emit. */
export function readBool(raw: unknown, label: string, dflt?: boolean): ArgResult<boolean | undefined> {
  if (!supplied(raw)) return ok(dflt, true)
  if (typeof raw === 'boolean') return ok(raw)
  const s = String(raw).trim().toLowerCase()
  if (s === 'true' || s === '1' || s === 'yes') return ok(true)
  if (s === 'false' || s === '0' || s === 'no') return ok(false)
  return bad(`${label} must be true or false.`)
}

/**
 * Collapse several `ArgResult`s into the first failure, so a tool can validate
 * everything up front and return one error:
 *
 *     const q = readString(input.query, 'query', { max: 500 })
 *     const s = readEnumList(input.stores, STORES, 'stores')
 *     const err = firstError(q, s); if (err) return { ok: false, error: err }
 */
export function firstError(...results: ArgResult<unknown>[]): string | null {
  for (const r of results) if (!r.ok) return r.error
  return null
}
