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
