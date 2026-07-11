import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createLogger } from '@shared/logger'
import {
  Settings,
  defaultSettings,
  SECRET_PATHS,
  type DeepPartialSettings
} from '@shared/settings'
import type { IConfigService } from '../contracts'

const log = createLogger('config')

/** A plain object (not array, not null) — the only thing we deep-merge into. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Recursively merge `patch` into `base`, returning a fresh object. Nested
 * plain objects are merged key-by-key; everything else (primitives, arrays)
 * replaces the base value.
 */
function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const key of Object.keys(patch)) {
    // Prototype-pollution guard: never merge these keys from an untrusted
    // (renderer-supplied) patch, or a crafted settings payload could poison
    // Object.prototype before Settings.parse runs.
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    const patchValue = patch[key]
    if (patchValue === undefined) continue
    const baseValue = out[key]
    if (isPlainObject(baseValue) && isPlainObject(patchValue)) {
      out[key] = deepMerge(baseValue, patchValue)
    } else {
      out[key] = patchValue
    }
  }
  return out
}

/**
 * Persisted application configuration.
 *
 * Loads + validates `~/.config/codexa/settings.json` on construction, falling
 * back to schema defaults if the file is missing or corrupt. Writes are atomic
 * (temp file + rename) and locked down to owner-only permissions (0600) so the
 * stored secrets (apiKey, botToken) don't leak to other local users.
 */
export class ConfigService implements IConfigService {
  private readonly dir: string
  private readonly file: string
  private settings: Settings

  constructor() {
    this.dir = path.join(os.homedir(), '.config', 'codexa')
    this.file = path.join(this.dir, 'settings.json')
    this.settings = this.load()
  }

  private load(): Settings {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch {
      // No file yet — first run. Use defaults silently.
      return defaultSettings()
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
    const result = Settings.safeParse(parsed)
    if (result.success) return result.data
    // Corrupt or legacy (incompatible) settings — reset to defaults and
    // rewrite the file so the bad state self-heals instead of warning forever.
    log.warn('settings invalid/legacy; resetting to defaults:', result.error.issues[0]?.message)
    const defaults = defaultSettings()
    try { this.write(defaults) } catch { /* best-effort */ }
    return defaults
  }

  get(): Settings {
    return this.settings
  }

  save(patch: DeepPartialSettings): Settings {
    // The renderer holds a REDACTED copy (secrets blanked to ''). If it saves
    // that back, an empty secret must NOT overwrite the stored one — strip
    // empty secret leaves from the patch so existing secrets are preserved.
    const cleaned = patch as unknown as Record<string, unknown>
    for (const dotted of SECRET_PATHS) {
      dropEmptySecret(cleaned, dotted.split('.'))
    }
    const merged = deepMerge(
      this.settings as unknown as Record<string, unknown>,
      cleaned
    )
    const next = Settings.parse(merged)
    this.write(next)
    this.settings = next
    return next
  }

  private write(settings: Settings): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    try { fs.chmodSync(this.dir, 0o700) } catch { /* best-effort on pre-existing dirs */ }
    const tmp = `${this.file}.${process.pid}.tmp`
    // Mode is passed at creation time (not chmod'd afterward) so there's no
    // window where the settings file — which can hold provider.apiKey and
    // telegram.botToken — sits at broader-than-intended permissions before
    // the follow-up chmod would have landed.
    try {
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch (err) {
      // A failed write/rename (disk full, EACCES) would otherwise leave the
      // half-written temp file behind. Remove it so it doesn't accumulate or
      // leak a partial secrets copy, then surface the original failure.
      try { fs.unlinkSync(tmp) } catch { /* tmp may not exist; ignore */ }
      throw err
    }
    try { fs.chmodSync(this.file, 0o600) } catch { /* rename should already preserve mode; belt-and-braces */ }
  }

  redacted(): Settings {
    const clone = structuredClone(this.settings)
    for (const dotted of SECRET_PATHS) {
      blankSecret(clone as unknown as Record<string, unknown>, dotted.split('.'))
    }
    return clone
  }
}

/**
 * Walk `segments` into `target` and delete the leaf if it is an empty string.
 * Used on incoming patches so a blanked secret ('') from the redacted renderer
 * copy is dropped rather than merged over the stored value. A real, non-empty
 * secret passes through untouched. Missing paths are silently ignored.
 */
function dropEmptySecret(target: Record<string, unknown>, segments: string[]): void {
  if (segments.length === 0) return
  const [head, ...rest] = segments
  if (head === undefined) return
  const child = target[head]
  if (rest.length === 0) {
    if (child === '') delete target[head]
    return
  }
  if (isPlainObject(child)) dropEmptySecret(child, rest)
}

/**
 * Walk `segments` into `target` and, if the leaf is a non-empty string, blank
 * it to `''`. Empty strings are preserved (no false "redacted" signal). Missing
 * paths are silently ignored.
 */
function blankSecret(target: Record<string, unknown>, segments: string[]): void {
  if (segments.length === 0) return
  const [head, ...rest] = segments
  if (head === undefined) return
  if (rest.length === 0) {
    const current = target[head]
    if (typeof current === 'string' && current !== '') {
      target[head] = ''
    }
    return
  }
  const child = target[head]
  if (isPlainObject(child)) {
    blankSecret(child, rest)
  }
}
