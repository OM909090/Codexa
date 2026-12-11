import path from 'node:path'
import fs from 'node:fs'
import { createLogger } from '@shared/logger'
import { isPlainObject } from '@shared/utils'
import { dataDir, chmodIfPosix } from './paths'
import {
  Settings,
  defaultSettings,
  SECRET_PATHS,
  REDACTED,
  RETIRED_SEARCH_ENGINE_DEFAULT,
  type DeepPartialSettings,
  type SettingsChange
} from '@shared/settings'
import { diffSettings, formatSettingsChange } from './settingsDiagnostics'
import type { IConfigService } from '../contracts'

const log = createLogger('config')

// ── Secrets at rest (audit C1) ──────────────────────────────────────────────
//
// settings.json holds provider.apiKey / telegram.botToken. File mode 0600
// protects against OTHER USERS on the machine, but anyone reading the disk
// image / backups / a synced folder got the raw keys. Electron's safeStorage
// encrypts with an OS-keyring-backed key, closing that gap. Design:
//   • DISK format is `enc:v1:<base64>` per secret leaf (SECRET_PATHS);
//   • MEMORY always holds PLAINTEXT (consumers need the real key);
//   • when safeStorage is unavailable (headless Linux without a keyring, unit
//     tests under plain node) we fall back to today's plaintext behavior and
//     log ONCE — never silently weaker;
//   • migration is automatic: a legacy plaintext secret is enveloped on the
//     next save AND re-written at boot, so no user action is required;
//   • Windows ACL note: POSIX mode 0o600 has no direct ACL equivalent on
//     Windows (`chmodIfPosix` is a no-op on win32), so on multi-user Windows
//     hosts secret confidentiality relies on Electron `safeStorage` (Windows
//     DPAPI per-user credential encryption) rather than filesystem mode bits.
const ENC_PREFIX = 'enc:v1:'
/** Plaintext escape prefix used only when safeStorage is unavailable and a
 *  literal user secret starts with `enc:v1:` or `plain:v1:`, so reload never
 *  mistakes it for ciphertext. */
const PLAIN_ESCAPE_PREFIX = 'plain:v1:'

interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(buf: Buffer): string
}

let safeStorageApi: SafeStorageLike | null | undefined
/** Test seam: force/clear the safeStorage implementation used by this module. */
export function __setSafeStorageForTests(v: SafeStorageLike | null): void {
  safeStorageApi = v
}

function getSafeStorage(): SafeStorageLike | null {
  if (safeStorageApi !== undefined) return safeStorageApi
  try {
    // Lazy require (NOT a top-level import): ConfigService is also constructed
    // under plain node in unit tests, where `electron` does not exist. Cache
    // both outcomes so this costs one lookup per process.
    const electron = require('electron') as { safeStorage?: SafeStorageLike }
    safeStorageApi = typeof electron?.safeStorage?.isEncryptionAvailable === 'function' ? electron.safeStorage : null
    if (!safeStorageApi) log.info('electron.safeStorage unavailable — secrets stay plaintext at rest (0600 file)')
  } catch (err) {
    // Expected under unit tests (no electron module). Logged so a REAL failure
    // to load electron in production is never indistinguishable from a test.
    log.debug('electron.safeStorage not loadable here — secrets stay plaintext at rest:', err)
    safeStorageApi = null
  }
  return safeStorageApi
}

/** Encrypt one plaintext secret leaf value for disk, or escape colliding
 *  prefixes when encryption is unavailable so reload never misreads plaintext
 *  as ciphertext. Already-locked ciphertexts are restored by `encryptSecrets`
 *  before calling this helper, so every input here is plaintext. */
function sealSecret(value: string, pathLabel: string): string {
  if (!value) return value
  const ss = getSafeStorage()
  if (ss && ss.isEncryptionAvailable()) {
    try {
      return ENC_PREFIX + ss.encryptString(value).toString('base64')
    } catch (err) {
      // Fall back to plaintext rather than losing the key entirely; loud because
      // silent degradation of secret protection is exactly what audits flag.
      log.warn(`could not encrypt ${pathLabel} for storage; writing plaintext (0600 file):`, err)
    }
  }
  if (value.startsWith(ENC_PREFIX) || value.startsWith(PLAIN_ESCAPE_PREFIX)) {
    return PLAIN_ESCAPE_PREFIX + value
  }
  return value
}

/**
 * Decrypt one sealed leaf back to plaintext.
 *
 * Returns `null` — explicitly distinct from `''` — when the ciphertext cannot be
 * opened (no keyring on this boot, keyring rotated, different OS user). That
 * distinction is the whole fix for the secret-destruction defect:
 *
 *   `''` means "the user has not configured this secret"
 *   `null` means "a secret IS stored but this process cannot read it"
 *
 * Collapsing the second case into the first is what allowed a headless boot to
 * overwrite a working, encrypted API key with an empty string on the next
 * unrelated `save()`. Consumers still see `''` in memory (so they raise their own
 * actionable "no API key" error), but {@link ConfigService} remembers the original
 * ciphertext and writes it back untouched.
 */
function openSecret(value: string, pathLabel: string): string | null {
  if (value.startsWith(PLAIN_ESCAPE_PREFIX)) {
    return value.slice(PLAIN_ESCAPE_PREFIX.length)
  }
  if (!value.startsWith(ENC_PREFIX)) return value
  const ss = getSafeStorage()
  if (!ss || !ss.isEncryptionAvailable()) {
    log.warn(`${pathLabel} is encrypted but no OS keyring is available in this session — it will be preserved, not overwritten`)
    return null
  }
  try {
    return ss.decryptString(Buffer.from(value.slice(ENC_PREFIX.length), 'base64'))
  } catch (err) {
    log.warn(`${pathLabel} is encrypted but could not be decrypted here (OS keyring changed?) — the stored value is preserved; reset it in Settings to replace it`, err)
    return null
  }
}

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
   * Secret leaves that are SEALED on disk but could not be opened in this
   * session, mapped dotted-path → the original `enc:v1:…` ciphertext.
   *
   * This is the guard against irreversible secret loss. Without it the sequence
   * was: boot with a keyring (secret sealed) → boot without one (`load()`
   * decrypts to `''`) → user toggles an unrelated preference → `save()` merges
   * the in-memory `''` over the ciphertext and `write()`s it. The user's only
   * copy of their API key was gone, with no backup and no warning.
   *
   * With the map, `encryptSecrets` restores the untouched ciphertext for any leaf
   * this process never managed to read, so a session that cannot USE a secret
   * also cannot DESTROY it. Writing a real new value for that leaf clears its
   * entry — the user has deliberately replaced it.
   */
  private readonly lockedSecrets = new Map<string, string>()

  /**
   * True when `settings.json` failed to read with a non-ENOENT I/O error
   * (EACCES, EBUSY, antivirus lock, etc.). While degraded, `save()` refuses to
   * overwrite the existing settings file with defaults so stored credentials
   * and preferences cannot be destroyed by a transient file lock.
   */
  private degradedReadOnly = false

  /**
   * @param configDir Config directory. Defaults to `~/.config/codexa`; tests
   *   pass an OS temp dir so a save never touches the real user settings file.
   */
  constructor(configDir?: string) {
    this.dir = configDir ?? dataDir()
    this.file = path.join(this.dir, 'settings.json')
    this.settings = this.load()
  }

  /** True when startup failed to read `settings.json` due to a non-ENOENT I/O error. */
  isDegradedReadOnly(): boolean {
    return this.degradedReadOnly
  }

  /** Retry reading `settings.json` from disk; clears degraded read-only mode if successful. */
  reload(): boolean {
    this.settings = this.load()
    return !this.degradedReadOnly
  }

  /** Explicit user opt-in to clear degraded read-only protection and allow overwriting `settings.json`. */
  resetDegradedReadOnly(): void {
    this.degradedReadOnly = false
  }

  /**
   * Dotted paths of secrets that exist on disk but are unreadable in this
   * session. Non-empty means the UI should tell the user their stored credential
   * is LOCKED (and that re-entering it will replace it) rather than rendering an
   * empty field that reads as "never configured".
   */
  lockedSecretPaths(): string[] {
    return [...this.lockedSecrets.keys()]
  }

  private load(): Settings {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
      this.degradedReadOnly = false
    } catch (err) {
      // A MISSING file is the normal first run — defaults, silently.
      // Anything else (EACCES, EIO, EBUSY, a directory in the way) enters
      // degraded read-only mode so a subsequent save() cannot silently clobber
      // the real settings file (and all stored secrets) with blank defaults.
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        this.degradedReadOnly = true
        log.error(
          `could not read settings at ${this.file} — entering degraded read-only mode (starting from DEFAULTS; saves refused until readable or reset):`,
          err
        )
      } else {
        this.degradedReadOnly = false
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
    if (result.success) {
      const loaded = this.decryptSecrets(result.data)
      // Boot-time migration (audit C1): a legacy PLAINTEXT secret is enveloped
      // on disk right away, so the at-rest upgrade needs no user action. The
      // in-memory copy stays plaintext; only the file changes.
      //
      // The check reads the ON-DISK form (`result.data`), not `loaded`: every
      // secret in `loaded` has just been DECRYPTED to plaintext, so testing it
      // reported "plaintext on disk" on every boot and rewrote settings.json each
      // launch even though nothing needed migrating.
      const ss = getSafeStorage()
      const hasPlainSecret =
        ss?.isEncryptionAvailable() &&
        SECRET_PATHS.some((dotted) => {
          const v = readPath(result.data as unknown as Record<string, unknown>, dotted.split('.'))
          return typeof v === 'string' && v !== '' && !v.startsWith(ENC_PREFIX)
        })
      // Boot-time migration: clear the retired `search.engines` default. It pinned
      // every web search to a fixed engine mix that included code verticals, and
      // because it was MATERIALIZED into existing settings files, changing the
      // schema default could not reach an install that already had it. Only the
      // exact retired string is touched — a user-chosen list is left alone.
      const retiredEngines = loaded.search?.engines === RETIRED_SEARCH_ENGINE_DEFAULT
      if (retiredEngines) {
        loaded.search.engines = ''
        log.info('cleared the retired search.engines default; SearXNG now selects engines per query')
      }
      if (hasPlainSecret || retiredEngines) {
        try {
          this.write(this.encryptSecrets(loaded))
          if (hasPlainSecret) log.info('migrated stored secrets to encrypted-at-rest form')
        } catch (err) {
          // Non-fatal: the next save re-encrypts / re-persists. Never block startup.
          log.debug('settings migration deferred:', err)
        }
      }
      return loaded
    }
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
      // Through `encryptSecrets`, NOT raw. `recover()` returns the in-memory
      // (plaintext) form, so writing it directly did two harmful things: it
      // downgraded every sealed secret back to plaintext on disk, and — for a
      // leaf that could not be decrypted this session — it wrote the `''`
      // placeholder over the ciphertext. The salvage path is exactly when the
      // user can least afford to lose their stored key.
      this.write(this.encryptSecrets(recovered))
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
    return this.decryptSecrets(recovered as unknown as Settings)
  }

  get(): Settings {
    return this.settings
  }

  save(patch: DeepPartialSettings): Settings {
    if (this.degradedReadOnly) {
      throw new Error(
        `Refusing to overwrite ${this.file} while in degraded read-only mode (settings could not be read on startup). Resolve file access and reload, or explicitly reset settings.`
      )
    }
    // The renderer holds a REDACTED copy (secrets blanked to ''). If it saves
    // that back, an empty secret must NOT overwrite the stored one — strip
    // empty secret leaves from the patch so existing secrets are preserved.
    // Stripped from a CLONE: the caller's object is not ours to mutate (a
    // renderer-side or test patch reused after save would lose its keys).
    const cleaned = (isPlainObject(patch) ? structuredClone(patch) : {}) as unknown as Record<string, unknown>
    for (const dotted of SECRET_PATHS) {
      dropEmptySecret(cleaned, dotted.split('.'))
    }
    const before = this.settings
    const merged = deepMerge(
      before as unknown as Record<string, unknown>,
      cleaned
    )
    const next = Settings.parse(merged)
    // Secrets are ENVELOPED only on disk; memory keeps plaintext so every
    // consumer (provider calls, bot login) sees the real key.
    this.write(this.encryptSecrets(next))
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

  /**
   * Seal every secret leaf for DISK (see ENC_PREFIX). Plaintext in → envelope
   * out when encryption is available; unchanged otherwise.
   *
   * NON-DESTRUCTIVE by construction: a leaf that is empty in memory *because it
   * could not be decrypted* is written back as the ORIGINAL ciphertext, never as
   * `''`. That is the one line standing between a keyring-less boot and the
   * permanent loss of the user's API key.
   */
  private encryptSecrets(settings: Settings): Settings {
    const clone = structuredClone(settings) as unknown as Record<string, unknown>
    for (const dotted of SECRET_PATHS) {
      const segs = dotted.split('.')
      const v = readPath(clone, segs)
      if (typeof v !== 'string') continue
      const preserved = this.lockedSecrets.get(dotted)
      if (preserved !== undefined) {
        if (v === '') {
          // Unreadable here and not replaced by the user → restore verbatim.
          writePath(clone, segs, preserved)
          continue
        }
        // The user supplied a real replacement while locked; stop preserving.
        this.lockedSecrets.delete(dotted)
        log.info(`${dotted} was replaced with a new value; the previous unreadable ciphertext is no longer preserved`)
      }
      writePath(clone, segs, sealSecret(v, dotted))
    }
    return clone as unknown as Settings
  }

  /**
   * Open every sealed leaf back to PLAINTEXT for memory (see openSecret).
   *
   * A leaf that fails to open is recorded in {@link lockedSecrets} with its
   * ciphertext and presented to consumers as `''`, so they raise their normal
   * "no credential configured" error instead of transmitting garbage — while the
   * stored value stays intact on disk.
   */
  private decryptSecrets(settings: Settings): Settings {
    const clone = structuredClone(settings) as unknown as Record<string, unknown>
    for (const dotted of SECRET_PATHS) {
      const segs = dotted.split('.')
      const v = readPath(clone, segs)
      if (typeof v !== 'string' || (!v.startsWith(ENC_PREFIX) && !v.startsWith(PLAIN_ESCAPE_PREFIX))) continue
      const opened = openSecret(v, dotted)
      if (opened === null) {
        this.lockedSecrets.set(dotted, v)
        writePath(clone, segs, '')
      } else {
        this.lockedSecrets.delete(dotted)
        writePath(clone, segs, opened)
      }
    }
    return clone as unknown as Settings
  }

  private write(settings: Settings): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    // This directory holds settings.json, which can contain provider.apiKey and
    // telegram.botToken. A failed tightening means it may be readable by other
    // users on the machine — an exposure, so never silent.
    try { chmodIfPosix(this.dir, 0o700) } catch (err) { warnPerms(this.dir, err) }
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
    try { chmodIfPosix(this.file, 0o600) } catch (err) { warnPerms(this.file, err) }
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
    if (seg === undefined || seg === '__proto__' || seg === 'constructor' || seg === 'prototype') return
    if (!isPlainObject(cur[seg])) cur[seg] = {}
    cur = cur[seg] as Record<string, unknown>
  }
  const last = segments[segments.length - 1]
  if (last !== undefined && last !== '__proto__' && last !== 'constructor' && last !== 'prototype') {
    cur[last] = value
  }
}

/**
 * Drop a secret leaf that carries no real value, so an incoming patch cannot
 * overwrite the stored secret with a placeholder.
 *
 * BOTH placeholder forms are dropped: `''` (a field the user left blank) and
 * {@link REDACTED} (the marker `blankSecret` now writes). Missing the second one
 * would be a data-loss bug — a settings round-trip would replace the real key
 * with the literal string `'***'`.
 */
function dropEmptySecret(target: Record<string, unknown>, segments: string[]): void {
  if (segments.length === 0) return
  const [head, ...rest] = segments
  if (head === undefined) return
  const child = target[head]
  if (rest.length === 0) {
    if (child === '' || child === REDACTED) delete target[head]
    return
  }
  if (isPlainObject(child)) dropEmptySecret(child, rest)
}

/**
 * Walk `segments` into `target` and, if the leaf is a non-empty string, replace
 * it with {@link REDACTED}. Empty strings are preserved, so "not set" stays
 * distinguishable from "set but hidden". Missing paths are silently ignored.
 *
 * WHY A SENTINEL AND NOT `''`: the renderer legitimately needs to know WHETHER a
 * secret is configured — never its value. Blanking to `''` destroyed that
 * distinction and silently broke three pieces of UI:
 *
 *   • `TelegramView`'s `hasToken` was permanently false, so `inactive` was
 *     permanently true: the page showed the bridge as not running even while it
 *     was connected, and the entire `channel:health` chip beside it was dead code
 *     that could never render.
 *   • the Settings API-key and bot-token fields could never show their
 *     `'•••••••• (saved)'` placeholder, so a user had no way to tell a saved key
 *     from an empty one — and re-typing it was the only way to be sure.
 *
 * `REDACTED` is a fixed marker, never a real credential, and `dropEmptySecret`
 * strips it from any patch coming back, so it can never be persisted.
 */
function blankSecret(target: Record<string, unknown>, segments: string[]): void {
  if (segments.length === 0) return
  const [head, ...rest] = segments
  if (head === undefined) return
  if (rest.length === 0) {
    const current = target[head]
    if (typeof current === 'string' && current !== '') {
      target[head] = REDACTED
    }
    return
  }
  const child = target[head]
  if (isPlainObject(child)) {
    blankSecret(child, rest)
  }
}
