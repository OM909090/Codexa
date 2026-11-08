/**
 * Credential-shape redaction in history lines (the external surface).
 * Regression: the stored chat carried "Lipun@2005" (a real password); the agent
 * should know a secret is present without ever seeing its substance.
 */
import { describe, it, expect } from 'vitest'
import { redactCredentialShapes, renderContextLine } from '../main/services/whatsapp/waContext'
describe('redactCredentialShapes', () => {
  it('redacts a key=value password', () => {
    expect(redactCredentialShapes('password: Lipun@2005')).toContain('[credential redacted]')
    expect(redactCredentialShapes('password: Lipun@2005')).not.toContain('Lipun@2005')
  })
  it('redacts after "OTP"', () => {
    expect(redactCredentialShapes('otp is 123456')).not.toContain('123456')
  })
  it('redacts an embedded Key:Value token', () => {
    expect(redactCredentialShapes('token ABCD1234:efgh5678')).not.toContain('efgh5678')
  })
  it('redacts a bare phrase that matches the embedded pattern', () => {
    expect(redactCredentialShapes('token=XK92ef:91jas')).toContain('[credential redacted]')
  })
  it('leaves ordinary small-talk untouched', () => {
    expect(redactCredentialShapes('namaste, kaisa hai?')).toBe('namaste, kaisa hai?')
    expect(redactCredentialShapes('Khelibu na')).toBe('Khelibu na')
  })
  it('handles the exact line seen in the real DM', () => {
    const out = redactCredentialShapes('Lipun@2005 caf')
    expect(out).not.toContain('Lipun@2005')
  })
})
describe('renderContextLine — external surface', () => {
  it('renders the redaction into history lines', () => {
    const line = renderContextLine(
      { id: 'm1', timestamp: Date.UTC(2026, 10, 7, 21, 0), content: 'Password maguchi', mediaType: '', author: 'contact', speaker: 'Ashish' },
      'Om',
      Date.UTC(2026, 10, 8)
    )
    expect(line).not.toContain('maguchi')
  })
  it('redacts even an all-keyword body', () => {
    const line = renderContextLine(
      { id: 'm2', timestamp: Date.UTC(2026, 10, 7, 21, 0), content: 'password: XK92efghij', mediaType: '', author: 'contact', speaker: 'Ashish' },
      'Om',
      Date.UTC(2026, 10, 8)
    )
    expect(line).toContain('[credential redacted]')
    expect(line).not.toContain('XK92efghij')
  })
})
