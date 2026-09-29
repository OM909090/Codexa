import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ConfigService, __setSafeStorageForTests } from '../main/core/ConfigService'

/**
 * Secrets-at-rest encryption (audit CRITICAL C1): provider.apiKey /
 * telegram.botToken must be stored on disk ONLY inside an `enc:v1:` envelope
 * when Electron safeStorage is available, while memory keeps plaintext for
 * consumers. Covers: round-trip, plaintext fallback, boot-time migration of a
 * legacy plaintext secret, and undecryptable-ciphertext recovery.
 */
const SECRET = 'sk-live-test-key-1234567890'

function tmpConfigDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'codexa-config-test-'))
}

/** Deterministic reversible "keyring" so ciphertext↔plaintext is assertable. */
const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string): Buffer => Buffer.from(`FAKE::${plain}`, 'utf8'),
  decryptString: (buf: Buffer): string => {
    const s = buf.toString('utf8')
    if (!s.startsWith('FAKE::')) throw new Error('decrypt failed')
    return s.slice('FAKE::'.length)
  }
}

afterEach(() => {
  __setSafeStorageForTests(null)
})

describe('ConfigService — secrets encrypted at rest', () => {
  it('envelopes the apiKey on disk but hands the REAL key to consumers', () => {
    const dir = tmpConfigDir()
    try {
      __setSafeStorageForTests(fakeSafeStorage)
      new ConfigService(dir).save({ provider: { apiKey: SECRET } })
      const raw = readFileSync(path.join(dir, 'settings.json'), 'utf8')
      expect(raw).not.toContain(SECRET)
      expect(raw).toContain('"apiKey": "enc:v1:')
      // A brand-new instance reads through the same keyring → real secret.
      expect(new ConfigService(dir).get().provider.apiKey).toBe(SECRET)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to plaintext (0600 file) when safeStorage is unavailable', () => {
    const dir = tmpConfigDir()
    try {
      __setSafeStorageForTests(null)
      new ConfigService(dir).save({ provider: { apiKey: SECRET } })
      const raw = readFileSync(path.join(dir, 'settings.json'), 'utf8')
      expect(raw).toContain(SECRET)
      expect(new ConfigService(dir).get().provider.apiKey).toBe(SECRET)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates a legacy PLAINTEXT secret to the envelope at first boot', () => {
    const dir = tmpConfigDir()
    try {
      // Era 0: written before encryption existed.
      __setSafeStorageForTests(null)
      new ConfigService(dir).save({ provider: { apiKey: SECRET } })
      expect(readFileSync(path.join(dir, 'settings.json'), 'utf8')).toContain(SECRET)
      // Era 1: safeStorage becomes available → constructing migrates on boot.
      __setSafeStorageForTests(fakeSafeStorage)
      expect(new ConfigService(dir).get().provider.apiKey).toBe(SECRET)
      expect(readFileSync(path.join(dir, 'settings.json'), 'utf8')).not.toContain(SECRET)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an UNDECIPHERABLE envelope degrades to empty (actionable error), never garbage', () => {
    const dir = tmpConfigDir()
    try {
      __setSafeStorageForTests(fakeSafeStorage)
      new ConfigService(dir).save({ provider: { apiKey: SECRET } })
      // Simulate a rotated OS keyring: swap in a keyring that can't open it.
      __setSafeStorageForTests({
        isEncryptionAvailable: () => true,
        encryptString: (p) => Buffer.from(p, 'utf8'),
        decryptString: () => {
          throw new Error('bad keyring')
        }
      })
      expect(new ConfigService(dir).get().provider.apiKey).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('an existing non-secret field round-trips byte-for-byte alongside sealing', () => {
    const dir = tmpConfigDir()
    try {
      __setSafeStorageForTests(fakeSafeStorage)
      const svc = new ConfigService(dir)
      svc.save({ provider: { model: 'test/model-a', apiKey: SECRET } })
      const next = svc.save({})
      expect(next.provider.model).toBe('test/model-a')
      expect(next.provider.apiKey).toBe(SECRET)
      expect(existsSync(path.join(dir, 'settings.json'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
