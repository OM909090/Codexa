/**
 * Settings save→persist→consume diagnostic trace (defect 1.24 / §2.24, Property 20).
 *
 * Task 6.3 [harden+repro]. The user's core complaint is "settings control
 * nothing"; the fix does NOT change settings behavior — it makes the loop
 * TRACEABLE so a genuinely-unwired control (its key changes but NO consumer
 * fires) can be told apart from an already-wired one.
 *
 * These headless tests cover the two observable halves of the trace:
 *   1. `ConfigService.save` records a REDACTED diff of the changed key-paths,
 *      exposed via `lastChange()` — a normal key shows its before→after value,
 *      a SECRET_PATHS leaf shows only that it changed (value `***`), and the raw
 *      secret NEVER appears anywhere in the trace or its log form.
 *   2. A no-op save (patch equal to current) records NO changed keys.
 *   3. The pure diff/`changedUnder` helpers the consumers use to log which key
 *      made them react.
 *
 * Preservation (Property 20): the diagnostic OBSERVES only — a save still merges,
 * persists, and returns exactly as before, and a stored secret is never clobbered
 * or leaked by the trace.
 *
 * ConfigService writes to `<configDir>/settings.json`; the test points it at an
 * OS temp dir (the pattern used by subagent-results.test.ts) so a save never
 * touches the real user settings file.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigService } from '../main/core/ConfigService'
import { diffSettings, formatSettingsChange, changedUnder } from '../main/core/settingsDiagnostics'
import { defaultSettings, REDACTED, type SettingsChange } from '../shared/settings'

// Distinctive raw secret values — asserted to be ABSENT from every trace form.
const API_KEY_OLD = 'sk-old-secret-aaaaaaaaaaaa'
const API_KEY_NEW = 'sk-new-secret-bbbbbbbbbbbb'
const BOT_TOKEN = 'bot-token-cccccccccccc-dddd'

describe('ConfigService.save diagnostic trace (§2.24 / Property 20)', () => {
  const dirs: string[] = []
  function freshConfig(): ConfigService {
    const dir = mkdtempSync(join(tmpdir(), 'codexa-config-diag-'))
    dirs.push(dir)
    return new ConfigService(dir)
  }
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('records the changed normal key and REDACTS the secret (raw secret never appears)', () => {
    const config = freshConfig()
    // Seed a secret first so the observed change is secret→secret (both redacted).
    config.save({ provider: { apiKey: API_KEY_OLD } })

    // A single save that changes BOTH a normal key and the secret.
    config.save({ provider: { model: 'openai/gpt-4o', apiKey: API_KEY_NEW } })

    const change = config.lastChange()
    expect(change).not.toBeNull()

    // Normal key: recorded as changed WITH its visible before→after value.
    expect(change!.changed).toContain('provider.model')
    const modelEntry = change!.entries.find((e) => e.path === 'provider.model')
    expect(modelEntry).toBeDefined()
    expect(modelEntry!.secret).toBe(false)
    expect(modelEntry!.from).toBe('') // schema default is the empty "auto/unset" sentinel (§2.25)
    expect(modelEntry!.to).toBe('openai/gpt-4o')

    // Secret: recorded as changed but REDACTED on both sides.
    expect(change!.changed).toContain('provider.apiKey')
    const secretEntry = change!.entries.find((e) => e.path === 'provider.apiKey')
    expect(secretEntry).toBeDefined()
    expect(secretEntry!.secret).toBe(true)
    expect(secretEntry!.from).toBe(REDACTED)
    expect(secretEntry!.to).toBe(REDACTED)

    // The raw secret MUST NOT appear ANYWHERE — not in the record, not in its
    // one-line log form. (New value redacted; old value never stored.)
    const serialized = JSON.stringify(change)
    expect(serialized).not.toContain(API_KEY_NEW)
    expect(serialized).not.toContain(API_KEY_OLD)
    const line = formatSettingsChange(change!)
    expect(line).not.toContain(API_KEY_NEW)
    expect(line).not.toContain(API_KEY_OLD)
    expect(line).toContain('provider.apiKey=***')
    expect(line).toContain('provider.model')
  })

  it('a no-op save (patch equal to current) records NO changed keys', () => {
    const config = freshConfig()
    config.save({ provider: { model: 'openai/gpt-4o' } })
    expect(config.lastChange()!.changed).toContain('provider.model')

    // Re-save the SAME value → nothing changed.
    config.save({ provider: { model: 'openai/gpt-4o' } })
    const change = config.lastChange()
    expect(change).not.toBeNull()
    expect(change!.changed).toEqual([])
    expect(change!.entries).toEqual([])
    expect(formatSettingsChange(change!)).toBe('(no changes)')

    // An empty patch is also a no-op.
    config.save({})
    expect(config.lastChange()!.changed).toEqual([])
  })

  it('PRESERVATION: the diagnostic never alters what is saved and never clobbers/leaks a stored secret (Property 20)', () => {
    const config = freshConfig()
    // Store a real secret. get() keeps it; redacted() replaces it with a marker.
    config.save({ provider: { apiKey: API_KEY_NEW } })
    expect(config.get().provider.apiKey).toBe(API_KEY_NEW)
    // The guarantee is that the REAL VALUE never reaches the renderer — asserted
    // directly, rather than by pinning one particular placeholder.
    expect(config.redacted().provider.apiKey).not.toBe(API_KEY_NEW)
    expect(JSON.stringify(config.redacted())).not.toContain(API_KEY_NEW)
    // The marker is a fixed non-secret sentinel (NOT '') so the renderer can
    // still tell "set but hidden" from "not set" — TelegramView's hasToken and
    // the Settings "(saved)" placeholders depend on that distinction.
    expect(config.redacted().provider.apiKey).toBe(REDACTED)
    // …and an UNSET secret stays empty, so the two states remain distinguishable.
    const fresh = freshConfig()
    expect(fresh.redacted().provider.apiKey).toBe('')

    // Saving the redacted copy back must NOT persist the marker over the real key.
    config.save({ provider: { apiKey: REDACTED } })
    expect(config.get().provider.apiKey).toBe(API_KEY_NEW)

    // A later normal-key save must return the correctly-merged settings AND keep
    // the stored secret intact (the diff observed the change, it did not touch it).
    const returned = config.save({ provider: { model: 'anthropic/claude-3.7-sonnet' } })
    expect(returned.provider.model).toBe('anthropic/claude-3.7-sonnet')
    expect(returned.provider.apiKey).toBe(API_KEY_NEW)
    expect(config.get().provider.apiKey).toBe(API_KEY_NEW)

    // Only the model shows in the trace; the untouched secret is not present.
    const change = config.lastChange()!
    expect(change.changed).toEqual(['provider.model'])
    expect(JSON.stringify(change)).not.toContain(API_KEY_NEW)
  })
})

describe('settingsDiagnostics.diffSettings (pure, redacted)', () => {
  it('flattens nested groups to dotted paths and detects array + primitive changes', () => {
    const before = defaultSettings()
    const after = structuredClone(before)
    after.search.maxResults = 25
    after.telegram.allowedChatIds = [123456]
    after.provider.promptCache = false

    const change = diffSettings(before, after)
    expect(change.changed).toContain('search.maxResults')
    expect(change.changed).toContain('telegram.allowedChatIds') // array leaf
    expect(change.changed).toContain('provider.promptCache')
    // Unchanged leaves are never reported.
    expect(change.changed).not.toContain('provider.model')
    expect(change.changed).not.toContain('voice.enabled')
  })

  it('reports NO change when nothing differs (deep-equal snapshots)', () => {
    const before = defaultSettings()
    const after = structuredClone(before)
    const change = diffSettings(before, after)
    expect(change.changed).toEqual([])
    expect(change.entries).toEqual([])
  })

  it('redacts EVERY SECRET_PATHS leaf regardless of value', () => {
    const before = defaultSettings()
    const after = structuredClone(before)
    after.provider.apiKey = API_KEY_NEW
    after.telegram.botToken = BOT_TOKEN

    const change = diffSettings(before, after)
    const serialized = JSON.stringify(change)
    // Neither secret's raw value may appear.
    expect(serialized).not.toContain(API_KEY_NEW)
    expect(serialized).not.toContain(BOT_TOKEN)
    for (const path of ['provider.apiKey', 'telegram.botToken']) {
      const entry = change.entries.find((e) => e.path === path)
      expect(entry, `${path} should be reported as changed`).toBeDefined()
      expect(entry!.secret).toBe(true)
      expect(entry!.from).toBe(REDACTED)
      expect(entry!.to).toBe(REDACTED)
    }
  })
})

describe('settingsDiagnostics.changedUnder (consumer key attribution)', () => {
  const change: SettingsChange = {
    at: 0,
    changed: ['voice.enabled', 'voice.sttModel', 'provider.model', 'telegram.botToken'],
    entries: []
  }

  it('returns only the paths under the given group prefix', () => {
    expect(changedUnder(change, 'voice').sort()).toEqual(['voice.enabled', 'voice.sttModel'])
    expect(changedUnder(change, 'provider')).toEqual(['provider.model'])
    expect(changedUnder(change, 'telegram')).toEqual(['telegram.botToken'])
    // A group that changed nothing → the consumer would log nothing (diagnosable).
    expect(changedUnder(change, 'whatsapp')).toEqual([])
  })

  it('does not match on a partial prefix (voice must not match voiceOver.*)', () => {
    const c: SettingsChange = { at: 0, changed: ['voiceOver.x'], entries: [] }
    expect(changedUnder(c, 'voice')).toEqual([])
  })

  it('returns [] for a null change or an empty diff', () => {
    expect(changedUnder(null, 'voice')).toEqual([])
    expect(changedUnder({ at: 0, changed: [], entries: [] }, 'voice')).toEqual([])
  })
})
