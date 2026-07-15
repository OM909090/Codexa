/**
 * signalLogFilter.isSignalNoise — must match ONLY by prefix.
 *
 * Regression guard: the predicate previously also matched with `includes()`,
 * which demoted ANY console line merely containing a short signature ("Bad MAC",
 * "Session error:") to debug — silently hiding genuine, unrelated errors. It
 * must match only when the message STARTS WITH a known-benign libsignal line.
 */
import { describe, it, expect } from 'vitest'
import { isSignalNoise } from '../main/services/signalLogFilter'

describe('signalLogFilter.isSignalNoise', () => {
  it('matches known benign libsignal lines by prefix', () => {
    expect(isSignalNoise(['Bad MAC'])).toBe(true)
    expect(isSignalNoise(['Session error: bad prekey'])).toBe(true)
    expect(isSignalNoise(['Failed to decrypt message with any known session'])).toBe(true)
    expect(isSignalNoise(['Closing session: reason'])).toBe(true)
    expect(isSignalNoise(['Key used already or never filled'])).toBe(true)
  })

  it('does NOT hide a real error that only CONTAINS a signature mid-string', () => {
    expect(isSignalNoise(['FATAL: database write failed (Bad MAC in payload)'])).toBe(false)
    expect(isSignalNoise(['Unexpected Session error: raised by our own code'])).toBe(false)
  })

  it('ignores non-string first args', () => {
    expect(isSignalNoise([{ err: 'Bad MAC' }])).toBe(false)
    expect(isSignalNoise([])).toBe(false)
    expect(isSignalNoise([42])).toBe(false)
  })
})
