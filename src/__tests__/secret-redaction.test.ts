import { describe, expect, it } from 'vitest'
import { redactSecretsInText, isSecretEnvKey, isSecretEnvValue } from '../main/security/EnvScrubber'

// ── Secret redaction (defense-in-depth exfiltration guard) ───────────────────
//
// redactSecretsInText is the LAST line before tool output / subagent summaries /
// log lines leave the process (renderer, disk, another agent, off-device). It
// must scrub known credential shapes while leaving ordinary prose intact — an
// over-eager redactor that mangles normal text is its own failure mode.

const REDACTED = '[redacted secret]'

describe('redactSecretsInText — scrubs known credential shapes', () => {
  it('redacts an OpenAI-style sk- key (incl. sk-proj / sk-or-v1 / sk-ant variants)', () => {
    for (const key of [
      'sk-abcdef0123456789ABCDEF',
      'sk-proj-abcdef0123456789ABCDEF',
      'sk-or-v1-abcdef0123456789abcdef',
      'sk-ant-abcdef0123456789ABCDEF'
    ]) {
      const out = redactSecretsInText(`here is my token ${key} keep it safe`)
      expect(out).not.toContain(key)
      expect(out).toContain(REDACTED)
    }
  })

  it('redacts a GitHub token (ghp_/gho_/ghu_/ghs_/ghr_)', () => {
    const out = redactSecretsInText('token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')
    expect(out).not.toContain('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')
    expect(out).toContain(REDACTED)
  })

  it('redacts an AWS access key id (AKIA…)', () => {
    const out = redactSecretsInText('creds AKIAIOSFODNN7EXAMPLE end')
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(out).toContain(REDACTED)
  })

  it('redacts a Google API key (AIza…)', () => {
    const out = redactSecretsInText('google AIzaSyD-abc123_DEF456ghi789JKL012mno34 done')
    expect(out).not.toContain('AIzaSyD-abc123_DEF456ghi789JKL012mno34')
    expect(out).toContain(REDACTED)
  })

  it('redacts a JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'
    const out = redactSecretsInText(`bearer ${jwt}`)
    expect(out).not.toContain(jwt)
    expect(out).toContain(REDACTED)
  })

  it('redacts a URL with embedded credentials', () => {
    const out = redactSecretsInText('connecting to postgres://admin:s3cr3tpw@db.internal:5432/app now')
    expect(out).not.toContain('s3cr3tpw')
    expect(out).toContain(REDACTED)
  })

  it('redacts an explicit credential key=value pair', () => {
    const out = redactSecretsInText('config has password = hunter2xyz in it')
    expect(out).not.toContain('hunter2xyz')
    expect(out).toContain(REDACTED)
  })

  it('redacts MULTIPLE secrets in one block of text', () => {
    const text = 'key sk-abcdef0123456789ABCDEF and gh gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 both'
    const out = redactSecretsInText(text)
    expect(out).not.toContain('sk-abcdef0123456789ABCDEF')
    expect(out).not.toContain('gho_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')
    // Two independent spans redacted, surrounding words preserved.
    expect(out.match(/\[redacted secret\]/g)).toHaveLength(2)
    expect(out.startsWith('key ')).toBe(true)
    expect(out.endsWith(' both')).toBe(true)
  })
})

describe('redactSecretsInText — leaves ordinary prose intact (no over-redaction)', () => {
  it('returns benign text unchanged', () => {
    const text = 'The build finished in 42 seconds and all 418 tests passed.'
    expect(redactSecretsInText(text)).toBe(text)
  })

  it('handles empty / falsy input without throwing', () => {
    expect(redactSecretsInText('')).toBe('')
  })

  it('does not touch a normal file path or identifier', () => {
    const text = 'edited src/main/security/EnvScrubber.ts and re-ran the suite'
    expect(redactSecretsInText(text)).toBe(text)
  })
})

describe('isSecretEnvKey — key-name heuristic', () => {
  it('flags known secret segments and exact names', () => {
    for (const k of ['API_KEY', 'MY_TOKEN', 'DB_PASSWORD', 'OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'JWT_SECRET']) {
      expect(isSecretEnvKey(k), k).toBe(true)
    }
  })

  it('flags whole secret-family prefixes (AZURE_, GCP_, …)', () => {
    expect(isSecretEnvKey('AZURE_CLIENT_ID')).toBe(true)
    expect(isSecretEnvKey('GCP_PROJECT')).toBe(true)
  })

  it('does NOT false-positive on benign names that merely contain a substring', () => {
    // AUTHOR contains "AUTH", KEYBOARD contains "KEY" — segment matching must not trip.
    for (const k of ['AUTHOR', 'KEYBOARD', 'PATH', 'HOME', 'LANG', 'MONKEY_ISLAND']) {
      expect(isSecretEnvKey(k), k).toBe(false)
    }
  })
})

describe('isSecretEnvValue — value-shape heuristic', () => {
  it('flags secret-shaped values (JWT, AKIA, high-entropy base64)', () => {
    expect(isSecretEnvValue('AKIAIOSFODNN7EXAMPLE')).toBe(true)
    expect(isSecretEnvValue('abcdefABCDEF0123456789+/abcdefABCDEF0123456789')).toBe(true)
    expect(isSecretEnvValue('e3b0c44298fc1c149afbf4c8996fb92427ae41e4')).toBe(false) // 40-char git SHA-1
  })

  it('ignores short values and human-readable strings with spaces', () => {
    expect(isSecretEnvValue('short')).toBe(false)
    expect(isSecretEnvValue('this is a normal sentence value')).toBe(false)
    expect(isSecretEnvValue('/usr/local/bin')).toBe(false)
  })
})
