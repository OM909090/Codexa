import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigService } from '../main/core/ConfigService'
import { REDACTED, SECRET_PATHS, isSecretSet } from '../shared/settings'

/**
 * SECRET PRESENCE MUST BE VISIBLE TO THE UI (without the value)
 * ─────────────────────────────────────────────────────────────
 * `ConfigService.redacted()` blanked every secret to `''`. The renderer never
 * needs the value — but it does need to know whether one is CONFIGURED, and `''`
 * makes "set but hidden" indistinguishable from "not set". Three pieces of UI
 * were silently dead as a result:
 *
 *   • `TelegramView`: `hasToken = Boolean(settings.telegram.botToken)` was always
 *     false, so `inactive = !enabled || !hasToken` was always true. The page
 *     reported the bridge as not running even while it was connected, and the
 *     `channel:health` chip rendered beside it could never be reached.
 *   • Settings API-key and bot-token fields: the `'•••••••• (saved)'` placeholder
 *     could never appear, so a user had no way to tell a stored key from an empty
 *     one.
 *
 * `redacted()` now writes the fixed {@link REDACTED} marker instead. The two
 * properties that make that safe are asserted here: the real value never leaves
 * the main process, and the marker can never be persisted back over the secret.
 */

const dirs: string[] = []

function freshConfig(): ConfigService {
  const dir = mkdtempSync(join(tmpdir(), 'codexa-secret-presence-'))
  dirs.push(dir)
  return new ConfigService(join(dir, 'settings.json'))
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const KEY = 'sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789'
const TOKEN = '123456789:AAF-realbottokenvaluegoeshere0123456789'

describe('isSecretSet', () => {
  it('treats the redaction marker as SET', () => {
    expect(isSecretSet(REDACTED)).toBe(true)
  })

  it('treats empty / missing as NOT set', () => {
    expect(isSecretSet('')).toBe(false)
    expect(isSecretSet(undefined)).toBe(false)
    expect(isSecretSet(null)).toBe(false)
  })

  it('treats a real value as SET (main-process callers)', () => {
    expect(isSecretSet(KEY)).toBe(true)
  })
})

describe('ConfigService.redacted — presence is preserved, the value is not', () => {
  it('reports a CONFIGURED secret as present without revealing it', () => {
    const config = freshConfig()
    config.save({ provider: { apiKey: KEY }, telegram: { botToken: TOKEN } })
    const red = config.redacted()

    // The exact thing the UI asks.
    expect(isSecretSet(red.provider.apiKey)).toBe(true)
    expect(isSecretSet(red.telegram.botToken)).toBe(true)
    // And the value is gone — checked over the whole serialized payload, not just
    // the one field, so a copy elsewhere in the tree would also fail this.
    const json = JSON.stringify(red)
    expect(json).not.toContain(KEY)
    expect(json).not.toContain(TOKEN)
  })

  it('reports an UNSET secret as absent', () => {
    const red = freshConfig().redacted()
    expect(isSecretSet(red.provider.apiKey)).toBe(false)
    expect(isSecretSet(red.telegram.botToken)).toBe(false)
  })

  it('distinguishes set from unset for EVERY declared secret path', () => {
    // Guards against a newly added SECRET_PATH regressing to the '' behaviour.
    //
    // Driven ENTIRELY off SECRET_PATHS and depth-generic. The previous version
    // hardcoded the two known paths and destructured `dotted.split('.')` into
    // exactly two segments, so adding `voice.cloud.token` (three segments) both
    // failed to be populated and read the wrong slot. A guard that has to be
    // hand-extended for each new secret is a guard that will be forgotten.
    const config = freshConfig()
    config.save(patchForEverySecret(`${KEY}-probe`) as never)
    const red = config.redacted() as unknown as Record<string, unknown>
    for (const dotted of SECRET_PATHS) {
      expect(readDotted(red, dotted), `${dotted} should be marked present`).toBe(REDACTED)
    }
  })

  it('redacts EVERY declared secret out of the serialized renderer payload', () => {
    const config = freshConfig()
    const values = new Map(SECRET_PATHS.map((p, i) => [p, `secret-value-${i}-${p.replace(/\W/g, '')}`]))
    const patch: Record<string, unknown> = {}
    for (const [dotted, value] of values) writeDotted(patch, dotted, value)
    config.save(patch as never)

    const json = JSON.stringify(config.redacted())
    for (const value of values.values()) {
      expect(json, 'a declared secret reached the renderer DTO').not.toContain(value)
    }
  })
})

/** Build a save patch that sets every declared secret path to `value`. */
function patchForEverySecret(value: string): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const dotted of SECRET_PATHS) writeDotted(patch, dotted, value)
  return patch
}

function writeDotted(target: Record<string, unknown>, dotted: string, value: unknown): void {
  const segs = dotted.split('.')
  let cur = target
  for (const seg of segs.slice(0, -1)) {
    if (typeof cur[seg] !== 'object' || cur[seg] === null) cur[seg] = {}
    cur = cur[seg] as Record<string, unknown>
  }
  cur[segs[segs.length - 1] as string] = value
}

function readDotted(source: Record<string, unknown>, dotted: string): unknown {
  let cur: unknown = source
  for (const seg of dotted.split('.')) {
    if (typeof cur !== 'object' || cur === null) return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

describe('ConfigService.save — the marker can never overwrite a stored secret', () => {
  it('ignores the marker coming back from the renderer', () => {
    // The realistic round-trip: the renderer holds redacted settings and saves.
    const config = freshConfig()
    config.save({ provider: { apiKey: KEY } })
    config.save({ provider: { apiKey: REDACTED } })
    expect(config.get().provider.apiKey).toBe(KEY)
  })

  it('still ignores an empty string (the previous placeholder)', () => {
    const config = freshConfig()
    config.save({ provider: { apiKey: KEY } })
    config.save({ provider: { apiKey: '' } })
    expect(config.get().provider.apiKey).toBe(KEY)
  })

  it('survives saving a WHOLE redacted settings object back', () => {
    // The worst case: every secret leaf arrives as the marker at once.
    const config = freshConfig()
    config.save({ provider: { apiKey: KEY }, telegram: { botToken: TOKEN } })
    config.save(config.redacted())
    expect(config.get().provider.apiKey).toBe(KEY)
    expect(config.get().telegram.botToken).toBe(TOKEN)
  })

  it('a REAL new value still replaces the old one', () => {
    // The marker guard must not block a genuine key rotation.
    const config = freshConfig()
    config.save({ provider: { apiKey: KEY } })
    const rotated = `${KEY}-rotated`
    config.save({ provider: { apiKey: rotated } })
    expect(config.get().provider.apiKey).toBe(rotated)
  })

  it('a non-secret field saved alongside the marker still applies', () => {
    const config = freshConfig()
    config.save({ provider: { apiKey: KEY } })
    config.save({ provider: { apiKey: REDACTED, model: 'anthropic/claude-sonnet' } })
    expect(config.get().provider.model).toBe('anthropic/claude-sonnet')
    expect(config.get().provider.apiKey).toBe(KEY)
  })
})

describe('main-process consumers still get the REAL secret', () => {
  it('get() is unredacted (the bridges need the actual token)', () => {
    // Redaction is a renderer boundary, not a storage change — if this regressed,
    // the Telegram bridge would authenticate with '***'.
    const config = freshConfig()
    config.save({ provider: { apiKey: KEY }, telegram: { botToken: TOKEN } })
    expect(config.get().provider.apiKey).toBe(KEY)
    expect(config.get().telegram.botToken).toBe(TOKEN)
  })
})
