import { createLogger } from '@shared/logger'

const log = createLogger('tools:args')

/**
 * Tolerant coercion for tool arguments that are DECLARED as arrays.
 *
 * Every provider hands us tool arguments as JSON that the model wrote, and
 * models routinely double-encode nested values — a parameter declared
 * `type: 'array'` arrives as a JSON *string* of that array instead:
 *
 *     { "agents": "[{\"role\":\"R\",\"task\":\"t\"}]" }   // not an array!
 *
 * A naive `Array.isArray(raw)` check reads that as "empty", and the call fails
 * with a validation error even though the model's intent was unambiguous and
 * fully recoverable. That is a provider-shape problem, not a user error, so the
 * runtime absorbs it here instead of bouncing it back to the model.
 *
 * Accepted shapes, in order:
 *   • a real array — the advertised contract, returned untouched;
 *   • a JSON string of that array (`"[...]"`) or of a single object (`"{...}"`);
 *   • a wrapper object around the list (`{ agents: [...] }`), for the caller's
 *     declared `wrapperKeys`;
 *   • a single bare object, wrapped into a one-element list.
 *
 * Anything unusable yields `[]` — callers keep their own "nothing usable"
 * error path. Never throws.
 *
 * IMPORTANT: when a tool inspects the same argument from more than one place
 * (e.g. a policy check AND the executor), every reader must go through this so
 * they cannot disagree about what the model asked for.
 */
export function coerceList(raw: unknown, wrapperKeys: readonly string[] = []): unknown[] {
  let value = raw
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return []
    // Only attempt a parse on something that actually looks like JSON; a plain
    // sentence is a different mistake and must not be reported as a parse bug.
    if (!/^[[{]/.test(trimmed)) return []
    try {
      value = JSON.parse(trimmed)
    } catch (err) {
      log.warn('a list argument arrived as an unparseable JSON string', err)
      return []
    }
  }
  if (Array.isArray(value)) return value
  if (!value || typeof value !== 'object') return []
  const obj = value as Record<string, unknown>
  for (const key of wrapperKeys) {
    const inner = obj[key]
    if (Array.isArray(inner)) return inner
    // A wrapper around a stringified list — one more layer of the same mistake.
    if (typeof inner === 'string') {
      const unwrapped = coerceList(inner)
      if (unwrapped.length > 0) return unwrapped
    }
  }
  // A single bare object where a list was declared: the model sent one item.
  return [obj]
}

/**
 * `coerceList` narrowed to strings, for arguments declared as arrays of strings
 * (`capabilities`, `dependsOn`, `refs`, ...). Also accepts a comma-separated
 * string, which is the other shape models reach for when they forget the array.
 * Entries are trimmed, blanks dropped, and the result bounded by `limit`.
 */
export function coerceStringList(raw: unknown, limit = 24): string[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    // Not JSON-shaped: treat as a delimited scalar list rather than discarding it.
    if (trimmed && !/^[[{]/.test(trimmed)) {
      return trimmed
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .slice(0, limit)
    }
  }
  return coerceList(raw)
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.trim())
    .slice(0, limit)
}
