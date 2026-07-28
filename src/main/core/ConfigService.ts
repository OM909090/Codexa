import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createLogger } from '@shared/logger'
import {
  Settings,
  defaultSettings,
  SECRET_PATHS,
  type DeepPartialSettings,
  type SettingsChange
} from '@shared/settings'
import { diffSettings, formatSettingsChange } from './settingsDiagnostics'
import type { IConfigService } from '../contracts'

const log = createLogger('config')

/**
 * Report a failed permission tightening on the settings dir/file. `settings.json`
 * can hold `provider.apiKey` and `telegram.botToken`, so a chmod that did not
 * take means those secrets may be readable by other users on the machine.
 * Not fatal (we still run), but never silent.
 */
function warnPerms(target: string, err: unknown): void {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return
  log.warn(`could not restrict permissions on ${target} — it may be readable by other users`, err)
}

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
  /**
   * Redacted diff of the most recent {@link save} (defect 1.24 / §2.24). Null
   * until the first save this session. Exposed via {@link lastChange} for the
   * dev-only settings diagnostics surface; secrets are already redacted.
   */
  private lastChangeRecord: SettingsChange | null = null

  /**
   * @param configDir Config directory. Defaults to `~/.config/codexa`; tests
   *   pass an OS temp dir so a save never touches the real user settings file.
   */
  constructor(configDir?: string) {
    this.dir = configDir ?? path.join(os.homedir(), '.config', 'codexa')
    this.file = path.join(this.dir, 'settings.json')
    this.settings = this.load()
  }

  private load(): Settings {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (err) {
      // A MISSING file is the normal first run — defaults, silently.
      // Anything else (EACCES, EIO, a directory in the way) previously took the
      // SAME path, so an unreadable settings file was indistinguishable from a
      // fresh install: the app silently reverted every preference AND every
      // stored secret to defaults, and the next save would overwrite the real
      // file. That must be loud.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        log.error(`could not read settings at ${this.file} — starting from DEFAULTS this session:`, err)
      }
      return defaultSettings()
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      // Unparseable JSON. `recover()` below salvages what it can and the file is
      // backed up, but the parse failure itself is the diagnostic that explains
      // why — it used to vanish entirely.
      log.warn('settings file is not valid JSON; attempting salvage:', err)
      parsed = null
    }
    const result = Settings.safeParse(parsed)
    if (result.success) return result.data
    // Corrupt or legacy/forward-version settings. Do NOT blindly overwrite the
    // ONLY copy with defaults — that destroys stored secrets (apiKey/botToken)
    // and every other valid preference. Instead: (1) back up the bad file so
    // nothing is unrecoverable, then (2) salvage every VALID top-level section
    // (and any stored secret) over defaults, so one bad field can't wipe the
    // rest. Only genuinely-invalid sections fall back to their defaults.
    log.warn('settings invalid/legacy; salvaging valid sections:', result.error.issues[0]?.message)
    const backup = this.backupCorrupt(raw)
    if (backup) log.warn(`backed up unparseable settings to ${backup}`)
    const recovered = this.recover(parsed)
    try {
      this.write(recovered)
    } catch (err) {
      // Persisting the salvaged settings failed (disk full / EACCES). Non-fatal
      // — we run with the recovered values in memory — but log WHY, because a
      // silent swallow here meant a repeatedly-failing write looked like the
      // salvage itself wasn't working across restarts.
      log.warn('failed to persist recovered settings (continuing in-memory):', err)
    }
    return recovered
  }

  /** Copy the current (unparseable) settings file aside so a reset can never
   *  make its contents — including secrets — unrecoverable. Best-effort. */
  private backupCorrupt(raw: string): string | null {
    try {
      const backup = `${this.file}.corrupt-${Date.now()}`
      fs.writeFileSync(backup, raw, { encoding: 'utf8', mode: 0o600 })
      return backup
    } catch (err) {
      // The whole point of the backup is that the corrupt contents — which can
      // include the only copy of the user's API key — stay recoverable. If it
      // fails, the caller is about to overwrite them, so say so.
      log.error('could not back up the corrupt settings file; its contents may be lost:', err)
      return null
    }
  }

  /**
   * Rebuild a valid Settings from a partially-invalid parsed object: keep every
   * top-level section that still parses on its own (so a bad field in ONE
   * section can't discard the others), default the sections that don't, and —
   * as a final safety net — preserve any stored secret string even if its
   * section had to be reset. Always returns a schema-valid result.
   */
  private recover(parsed: unknown): Settings {
    const source = isPlainObject(parsed) ? parsed : {}
    const shape = Settings.shape as Record<string, { safeParse(v: unknown): { success: boolean; data?: unknown } }>
    const salvaged: Record<string, unknown> = {}
    for (const key of Object.keys(shape)) {
      const sub = shape[key]
      if (!sub) continue
      const r = sub.safeParse(source[key])
      if (r.success) salvaged[key] = r.data
      // else: omit → Settings.parse applies that section's default below.
    }
    const recovered = Settings.parse(salvaged) as unknown as Record<string, unknown>
    // Final net: a valid stored secret survives even if its section reset.
    for (const dotted of SECRET_PATHS) {
      const segs = dotted.split('.')
      const val = readPath(source, segs)
      if (typeof val === 'string' && val) writePath(recovered, segs, val)
    }
    return recovered as unknown as Settings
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
    const before = this.settings
    const merged = deepMerge(
      before as unknown as Record<string, unknown>,
      cleaned
    )
    const next = Settings.parse(merged)
    this.write(next)
    this.settings = next
    // Diagnostic trace (§2.24 / Property 20): record + log a REDACTED diff of the
    // changed key-paths so the save→settings:changed→consume loop is traceable
    // (a key that changes but drives no consumer is thereby diagnosable as
    // unwired). Purely observational and runs AFTER the write above — it never
    // alters what was saved. A secret's value is never logged; only that its key
    // changed (see diffSettings). O(changed keys).
    this.lastChangeRecord = diffSettings(before, next)
    if (this.lastChangeRecord.changed.length > 0) {
      log.info(
        `save changed ${this.lastChangeRecord.changed.length} key(s):`,
        formatSettingsChange(this.lastChangeRecord)
      )
    } else {
      log.debug('save was a no-op (no keys changed)')
    }
    return next
  }

  /**
   * The redacted diff of the most recent {@link save} (dev diagnostics, §2.24),
   * or null if nothing has been saved this session. Secret values are already
   * redacted — the raw secret is never present. Consumers of `settings:changed`
   * read this to log which key made them react.
   */
  lastChange(): SettingsChange | null {
    return this.lastChangeRecord
  }

  private write(settings: Settings): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    // This directory holds settings.json, which can contain provider.apiKey and
    // telegram.botToken. A failed tightening means it may be readable by other
    // users on the machine — an exposure, so never silent.
    try { fs.chmodSync(this.dir, 0o700) } catch (err) { warnPerms(this.dir, err) }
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
      try {
        fs.unlinkSync(tmp)
      } catch (cleanupErr) {
        // A leftover temp file is a partial copy of the settings — including
        // secrets — at an unknown path. Report it so it can be removed.
        if ((cleanupErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          log.warn(`could not remove the partial settings temp file ${tmp}:`, cleanupErr)
        }
      }
      throw err
    }
    try { fs.chmodSync(this.file, 0o600) } catch (err) { warnPerms(this.file, err) }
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
/** Read a dotted path out of a nested object; undefined if any segment misses. */
function readPath(obj: Record<string, unknown>, segments: string[]): unknown {
  let cur: unknown = obj
  for (const seg of segments) {
    if (!isPlainObject(cur)) return undefined
    cur = cur[seg]
  }
  return cur
}

/** Write `value` at a dotted path, creating intermediate plain objects. */
function writePath(obj: Record<string, unknown>, segments: string[], value: unknown): void {
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]
    if (seg === undefined) return
    if (!isPlainObject(cur[seg])) cur[seg] = {}
    cur = cur[seg] as Record<string, unknown>
  }
  const last = segments[segments.length - 1]
  if (last !== undefined) cur[last] = value
}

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
