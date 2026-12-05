/**
 * Shared zero-dependency backend & cross-layer utility primitives.
 *
 * Consolidates small pure helpers that were previously duplicated across
 * multiple main-process services (providers, tools, knowledge, marketplace,
 * search, voice, git, and config).
 */

/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Type guard for plain key-value objects (not null, not arrays). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Escape a literal string for safe inclusion inside a RegExp pattern. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Resolve after `ms` milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Normalize an arbitrary title/name into a lowercase ASCII URL/ID slug.
 * Falls back to `fallback` when no alphanumeric characters remain.
 */
export function slugify(s: string, maxLen = 40, fallback = 'server'): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, maxLen) || fallback
  )
}

/** Clamp a numeric value into the unit interval `[0, 1]`. */
export function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}
