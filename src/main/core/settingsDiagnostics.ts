import {
  SECRET_PATHS,
  REDACTED,
  type Settings,
  type SettingsChange,
  type SettingsChangeEntry
} from '@shared/settings'

/**
 * Settings save→consume diagnostic helpers (defect 1.24 / §2.24, Property 20).
 *
 * Pure, allocation-light functions that let `ConfigService.save` record a
 * REDACTED diff of the keys a save changed, and let each `settings:changed`
 * consumer (VoiceEngine, syncWakeWord, telegram/whatsapp reconfigure) log WHICH
 * key made it react. Together they make the save→persist→`settings:changed`
 * →consume loop traceable, so a genuinely-unwired control (its key changes but
 * NO consumer fires) is distinguishable from an already-wired one.
 *
 * These OBSERVE only — they never alter what is saved or which consumer fires
 * (Property 20). Secret leaves ({@link SECRET_PATHS}) are detected as changed by
 * comparing their real values in-memory, but their VALUES never leave this
 * module: they are replaced with {@link REDACTED} in every returned record.
 */

const SECRET_SET = new Set<string>(SECRET_PATHS)

/** A plain object (not array, not null) — the only thing we descend into. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Flatten a settings object into dotted-path → leaf-value pairs — one level per
 * nested plain object; arrays and primitives are leaves. O(leaves).
 */
function flatten(obj: Record<string, unknown>, prefix: string, out: Map<string, unknown>): void {
  for (const key of Object.keys(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    const value = obj[key]
    if (isPlainObject(value)) flatten(value, path, out)
    else out.set(path, value)
  }
}

/**
 * Structural equality good enough for settings leaves: primitives compare by
 * value; arrays (e.g. `telegram.allowedChatIds`, `whatsapp.allowedJids`) compare
 * by their JSON form so an unchanged allowlist is not reported as a change.
 */
function leafEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    return JSON.stringify(a) === JSON.stringify(b)
  }
  return false
}

/**
 * Diff two settings snapshots into a REDACTED {@link SettingsChange} (§2.24).
 * Only changed leaves are recorded (O(changed leaves) entries). A secret leaf is
 * reported as changed but its value is redacted to {@link REDACTED} in both
 * `from` and `to`, so the raw secret never leaves this function.
 */
export function diffSettings(before: Settings, after: Settings): SettingsChange {
  const flatBefore = new Map<string, unknown>()
  const flatAfter = new Map<string, unknown>()
  flatten(before as unknown as Record<string, unknown>, '', flatBefore)
  flatten(after as unknown as Record<string, unknown>, '', flatAfter)

  const entries: SettingsChangeEntry[] = []
  const paths = new Set<string>([...flatBefore.keys(), ...flatAfter.keys()])
  for (const path of paths) {
    if (leafEqual(flatBefore.get(path), flatAfter.get(path))) continue
    const secret = SECRET_SET.has(path)
    entries.push({
      path,
      secret,
      from: secret ? REDACTED : flatBefore.get(path),
      to: secret ? REDACTED : flatAfter.get(path)
    })
  }
  return { at: Date.now(), changed: entries.map((e) => e.path), entries }
}

/** Render a leaf value compactly + secret-safely for a one-line log. */
function fmtValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.length} item(s)]` // never dump list contents
  return String(value)
}

/**
 * Render a {@link SettingsChange} as a compact, secret-safe one-line string for
 * the `config` log. Secret leaves show `path=***`; other leaves show
 * `path: from→to`.
 */
export function formatSettingsChange(change: SettingsChange): string {
  if (change.entries.length === 0) return '(no changes)'
  return change.entries
    .map((e) => (e.secret ? `${e.path}=${REDACTED}` : `${e.path}: ${fmtValue(e.from)}→${fmtValue(e.to)}`))
    .join(', ')
}

/**
 * Return the subset of a change's dotted paths that fall under any of
 * `prefixes` — a group name like `voice` matches `voice` itself and any
 * `voice.*` leaf. Used by `settings:changed` consumers to log exactly which key
 * made them react, so a control whose key changed but fired no consumer is
 * diagnosable as unwired (§2.24). Returns `[]` when there is no change yet.
 */
export function changedUnder(change: SettingsChange | null, ...prefixes: string[]): string[] {
  if (!change || change.changed.length === 0) return []
  return change.changed.filter((p) => prefixes.some((pre) => p === pre || p.startsWith(`${pre}.`)))
}
