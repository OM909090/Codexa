import { swallow } from '@shared/swallow'

/**
 * Centralized, exception-safe wrapper around `window.localStorage`.
 *
 * Guards every read/write/remove against `SecurityError` (restricted/sandboxed
 * storage), `QuotaExceededError`, SSR/non-DOM environments, and malformed JSON.
 */

function storage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function safeGetItem(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null
  } catch (err) {
    swallow(err, 'ui.storage_get_failed', { key })
    return null
  }
}

export function safeSetItem(key: string, value: string): boolean {
  try {
    const s = storage()
    if (!s) return false
    s.setItem(key, value)
    return true
  } catch (err) {
    swallow(err, 'ui.storage_set_failed', { key })
    return false
  }
}

export function safeRemoveItem(key: string): boolean {
  try {
    const s = storage()
    if (!s) return false
    s.removeItem(key)
    return true
  } catch (err) {
    swallow(err, 'ui.storage_remove_failed', { key })
    return false
  }
}

export function safeGetJson<T>(key: string, fallback: T): T {
  const raw = safeGetItem(key)
  if (raw === null) return fallback
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    swallow(err, 'ui.storage_parse_failed', { key })
    return fallback
  }
}

export function safeSetJson(key: string, value: unknown): boolean {
  try {
    return safeSetItem(key, JSON.stringify(value))
  } catch (err) {
    swallow(err, 'ui.storage_stringify_failed', { key })
    return false
  }
}

/**
 * Reads a finite numeric value from storage, returning `fallback` whenever the
 * key is missing (`raw === null`), empty, or not a finite number.
 * Avoids the `Number(null) === 0` pitfall.
 */
export function safeGetNumber(key: string, fallback: number): number {
  const raw = safeGetItem(key)
  if (raw === null || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}
