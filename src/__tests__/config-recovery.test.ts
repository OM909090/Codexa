/**
 * ConfigService corrupt / forward-version settings recovery.
 *
 * Regression guard for the data-loss fix: a single invalid field must NOT wipe
 * the whole settings file (which previously destroyed provider.apiKey +
 * telegram.botToken). The loader now (1) backs up the unparseable file and
 * (2) salvages every VALID top-level section plus any stored secret over
 * defaults, so one bad field only resets its own section.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ConfigService } from '../main/core/ConfigService'
import { RETIRED_SEARCH_ENGINE_DEFAULT } from '../shared/settings'

describe('ConfigService — corrupt/forward-version settings recovery', () => {
  let dir: string
  const file = (): string => path.join(dir, 'settings.json')

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexa-cfg-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('preserves a stored secret even when its own section has an invalid field', () => {
    // `temperature: 'hot'` is the wrong type (number 0..2) → the whole provider
    // section fails to parse and resets, but the secret-salvage net restores the
    // apiKey that was present in the file.
    fs.writeFileSync(
      file(),
      JSON.stringify({ provider: { apiKey: 'sk-secret-123', temperature: 'hot' } })
    )
    const cfg = new ConfigService(dir)
    expect(cfg.get().provider.apiKey).toBe('sk-secret-123')
  })

  it('keeps a VALID section intact when a DIFFERENT section is invalid', () => {
    fs.writeFileSync(
      file(),
      JSON.stringify({
        provider: { apiKey: 'sk-abc', model: 'my-model' }, // fully valid
        voice: { rate: 'fast' } // wrong type (number 0.5..2) → voice resets only
      })
    )
    const cfg = new ConfigService(dir)
    const s = cfg.get()
    expect(s.provider.apiKey).toBe('sk-abc')
    expect(s.provider.model).toBe('my-model')
    expect(s.voice.rate).toBe(1.0) // reset to default, provider untouched
  })

  it('backs up the unparseable file instead of destroying it, and returns defaults', () => {
    fs.writeFileSync(file(), '{ this is not valid json at all')
    const cfg = new ConfigService(dir)
    expect(cfg.get().provider.apiKey).toBe('') // clean defaults, no throw
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.corrupt-'))
    expect(backups.length).toBeGreaterThanOrEqual(1)
    // The backup retains the original bytes so nothing is unrecoverable.
    const backupPath = path.join(dir, backups[0]!)
    expect(fs.readFileSync(backupPath, 'utf8')).toBe('{ this is not valid json at all')
  })

  it('round-trips a fully valid file unchanged (no backup, no reset)', () => {
    fs.writeFileSync(
      file(),
      JSON.stringify({ provider: { apiKey: 'sk-live', model: 'x/y', temperature: 0.5 } })
    )
    const cfg = new ConfigService(dir)
    expect(cfg.get().provider.apiKey).toBe('sk-live')
    expect(cfg.get().provider.model).toBe('x/y')
    expect(cfg.get().provider.temperature).toBe(0.5)
    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('settings.json.corrupt-'))
    expect(backups.length).toBe(0)
  })
})

/**
 * Boot-time migration of the retired `search.engines` default.
 *
 * THE BUG: `search.engines` defaulted to a fixed six-engine list that mixed
 * general-web engines with the `github`/`stackoverflow` IT verticals, and the
 * web-search tool pins it onto EVERY query (`engines=` overrides SearXNG's own
 * category routing). A current-affairs search therefore spent result slots on code
 * verticals, which return unrelated hits with empty snippets — and the tool does
 * no relevance re-ranking, so whatever came back was what the model read.
 *
 * WHY A MIGRATION AND NOT JUST A NEW DEFAULT: a zod default only applies to an
 * ABSENT field. This value was materialized into every settings.json the first
 * time it was written, so changing the default would have fixed new installs and
 * left every existing one pinned to the bad mix.
 */
describe('ConfigService — retired search.engines default', () => {
  let dir: string
  const file = (): string => path.join(dir, 'settings.json')

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexa-cfg-engines-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('clears the retired list on load so SearXNG selects engines per query', () => {
    fs.writeFileSync(file(), JSON.stringify({ search: { engines: RETIRED_SEARCH_ENGINE_DEFAULT } }))
    expect(new ConfigService(dir).get().search.engines).toBe('')
  })

  it('persists the cleared value, so it does not have to be re-migrated every boot', () => {
    fs.writeFileSync(file(), JSON.stringify({ search: { engines: RETIRED_SEARCH_ENGINE_DEFAULT } }))
    new ConfigService(dir)
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).search.engines).toBe('')
  })

  it('leaves a USER-CHOSEN engine list alone', () => {
    // Only the exact retired string is touched — a deliberate narrow engine set is
    // a legitimate preference and must survive.
    fs.writeFileSync(file(), JSON.stringify({ search: { engines: 'duckduckgo' } }))
    expect(new ConfigService(dir).get().search.engines).toBe('duckduckgo')
  })

  it('leaves the rest of the search section untouched while migrating', () => {
    fs.writeFileSync(
      file(),
      JSON.stringify({
        search: { enabled: false, endpoint: 'http://127.0.0.1:8888', engines: RETIRED_SEARCH_ENGINE_DEFAULT, maxResults: 25 }
      })
    )
    const s = new ConfigService(dir).get().search
    expect(s.engines).toBe('')
    expect(s.enabled).toBe(false)
    expect(s.endpoint).toBe('http://127.0.0.1:8888')
    expect(s.maxResults).toBe(25)
  })

  it('defaults a FRESH install to empty (no engine pinning)', () => {
    expect(new ConfigService(dir).get().search.engines).toBe('')
  })
})
