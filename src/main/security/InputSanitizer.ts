/**
 * Defensive scrubbing for untrusted structured input (IPC payloads, MCP tool
 * inputs, etc). The primary job is prototype-pollution safety: recursively
 * strip the dangerous keys `__proto__`, `constructor`, and `prototype` so a
 * crafted payload can't poison Object.prototype downstream.
 *
 * Hardening:
 *   - Recursion depth limit prevents stack overflow from deeply nested payloads.
 *   - Total node count cap prevents CPU exhaustion from wide/deep object graphs.
 *   - String length enforcement at sanitization time.
 *   - Control character stripping from string values (null bytes, etc.).
 */

import { createLogger } from '@shared/logger'

const log = createLogger('security:sanitizer')

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

/** Maximum nesting depth before sanitization refuses to recurse deeper. */
const MAX_DEPTH = 64

/** Maximum total nodes (objects + arrays + primitives) processed per call. */
const MAX_NODES = 50_000

/** Maximum individual string length preserved during sanitization. */
const MAX_STRING_LENGTH = 1_048_576 // 1 MiB per string

/**
 * Control and directional spoofing characters that must never appear in
 * sanitized text values:
 *   - C0 controls (except \t, \n, \r) + DEL (\x7F)
 *   - C1 controls (\u0080-\u009F, including 8-bit CSI \u009B)
 *   - Unicode BiDi overrides / isolates / marks (Trojan Source spoofing)
 */
const CONTROL_CHAR_RE =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\u0080-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

export class InputSanitizer {
  /**
   * Returns a structurally-cloned copy of `obj` with prototype-pollution keys
   * removed at every depth. Primitives pass through unchanged. The return type
   * mirrors the input for ergonomics, though dangerous keys are gone.
   *
   * Throws if the payload exceeds depth or node-count safety limits.
   */
  sanitizeObject<T>(obj: T): T {
    const state = { nodeCount: 0 }
    return this.scrub(obj, new WeakMap(), 0, state) as T
  }

  /** Truncate a string to at most `max` characters (non-negative). */
  clampString(s: string, max: number): string {
    if (max <= 0) return ''
    return s.length > max ? s.slice(0, max) : s
  }

  /** Strip C0/C1 control characters and BiDi overrides from a string (preserves \t, \n, \r). */
  stripControlChars(s: string): string {
    return s.replace(CONTROL_CHAR_RE, '')
  }

  /**
   * Validate payload size before deserialization. Returns true if the raw JSON
   * string is within acceptable bounds for processing.
   */
  isPayloadSizeAcceptable(raw: string | Buffer, maxBytes: number = 10_485_760): boolean {
    const size = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.byteLength
    return size <= maxBytes
  }

  private scrub(
    value: unknown,
    seen: WeakMap<object, unknown>,
    depth: number,
    state: { nodeCount: number }
  ): unknown {
    state.nodeCount++
    if (state.nodeCount > MAX_NODES) {
      throw new Error('InputSanitizer: payload exceeds maximum node count — rejecting')
    }

    if (value === null || typeof value !== 'object') {
      // Sanitize strings: enforce length cap and strip dangerous control chars.
      if (typeof value === 'string') {
        let s = value
        if (s.length > MAX_STRING_LENGTH) {
          log.warn('truncated oversized string during sanitization', {
            originalLength: s.length,
            maxLength: MAX_STRING_LENGTH
          })
          s = s.slice(0, MAX_STRING_LENGTH)
        }
        // Strip C0/C1 controls and BiDi overrides — terminal escape sequences,
        // 8-bit CSI, Trojan Source overrides, NUL, DEL, etc. are all injection
        // vectors. \t, \n, \r are preserved so legitimate text survives.
        // (Called unconditionally: `.test()` on a global regex is stateful, so
        // guarding with it would intermittently miss leading control chars.)
        return this.stripControlChars(s)
      }
      if (typeof value === 'bigint') {
        return value.toString()
      }
      return value
    }

    if (depth >= MAX_DEPTH) {
      throw new Error(`InputSanitizer: payload exceeds maximum nesting depth (${MAX_DEPTH})`)
    }

    const existing = seen.get(value)
    if (existing !== undefined) {
      return existing
    }

    if (Array.isArray(value)) {
      const out: unknown[] = []
      seen.set(value, out)
      for (const item of value) {
        out.push(this.scrub(item, seen, depth + 1, state))
      }
      return out
    }

    // Well-known non-plain objects: preserve binary/collection types and guard
    // invalid Dates so they neither crash nor collapse into `{}` / indexed objects.
    if (value instanceof Date) {
      return Number.isFinite(value.getTime()) ? value.toISOString() : null
    }
    if (value instanceof RegExp) {
      return value.source
    }
    if (Buffer.isBuffer(value)) {
      const copy = Buffer.from(value)
      seen.set(value, copy)
      return copy
    }
    if (ArrayBuffer.isView(value)) {
      const sliced = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
      if (value instanceof DataView) {
        const copy = new DataView(sliced)
        seen.set(value, copy)
        return copy
      }
      const TypedCtor = value.constructor as new (buf: ArrayBufferLike) => ArrayBufferView
      const copy = new TypedCtor(sliced)
      seen.set(value, copy)
      return copy
    }
    if (value instanceof ArrayBuffer) {
      const copy = value.slice(0)
      seen.set(value, copy)
      return copy
    }
    if (value instanceof Map) {
      const out = new Map<unknown, unknown>()
      seen.set(value, out)
      for (const [k, v] of value.entries()) {
        out.set(this.scrub(k, seen, depth + 1, state), this.scrub(v, seen, depth + 1, state))
      }
      return out
    }
    if (value instanceof Set) {
      const out = new Set<unknown>()
      seen.set(value, out)
      for (const item of value.values()) {
        out.add(this.scrub(item, seen, depth + 1, state))
      }
      return out
    }

    // Rebuild EVERY remaining object — plain, prototype-polluted, or a class
    // instance — from its own enumerable string keys into a null-prototype
    // object. This is the core prototype-pollution defense: we never copy the
    // (possibly poisoned) prototype, only legitimate own data, and we drop the
    // forbidden keys (`__proto__`, `constructor`, `prototype`) at every depth.
    //
    // Note: an object literal written as `{ __proto__: {...} }` does NOT create
    // an own `__proto__` key — it reassigns the prototype. Because we ignore the
    // prototype entirely and rebuild from own keys, such pollution is discarded
    // automatically while the surrounding data is preserved.
    const out: Record<string, unknown> = Object.create(null)
    seen.set(value, out)
    // Object.keys returns only own enumerable string keys (never symbols).
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) {
        continue
      }
      const child = (value as Record<string, unknown>)[key]
      out[key] = this.scrub(child, seen, depth + 1, state)
    }
    return out
  }
}
