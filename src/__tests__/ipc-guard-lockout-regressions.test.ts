import { describe, expect, it } from 'vitest'
import { IpcGuard } from '../main/security/IpcGuard'
import { RateLimiter } from '../main/security/RateLimiter'
import type { WorkspaceId } from '../shared/types'

/**
 * Section 4, item 8 — the WhatsApp lock-up.
 *
 * A normal WhatsApp session locked the WHOLE main window out of EVERY IPC
 * channel for five minutes ("IpcGuard: sender 1 is temporarily locked out
 * due to repeated violations"). The cause was in the guard, not in the
 * channels named in the log (log:client, whatsapp:download-media,
 * workspace:files-list, background:list, window:control — those were the
 * VICTIMS: checkLockout runs before every handler, so any invoke attempted
 * while locked out fails with the lockout error):
 *
 *   1. every rate-limit rejection recorded a denial in ONE global per-sender
 *      bucket, and 10 denials in 60s locked the sender out of all channels;
 *   2. the RateLimiter records EVERY over-limit call, so one legitimate burst
 *      — hundreds of parallel whatsapp:download-media invokes when a
 *      media-heavy group mounts, or a log:client flush of up to 200 lines —
 *      produced dozens of denials in under a second and tripped the lockout
 *      immediately;
 *   3. once locked out, the renderer kept calling (polling, logging, window
 *      controls), so the log filled with lockout errors on many channels, and
 *      after the five minutes expired the still-mounted burst re-tripped it.
 *
 * The fix: a rate-limit rejection is backpressure, not a violation. The
 * excess call is already refused — that IS the flood protection — so it no
 * longer feeds the lockout counter. The lockout still fires on abuse-class
 * denials (unregistered channel, ownership mismatch, oversized payload),
 * which is what the counter is for.
 *
 * These tests pin both halves: bursts must not lock out, abuse still must.
 */

function guard(): IpcGuard {
  return new IpcGuard(new RateLimiter())
}

/** Fire `n` calls against one channel's rate limit; returns how many were refused. */
function hammer(g: IpcGuard, sender: number, channel: string, n: number, limit: number, windowMs = 10_000): number {
  g.registerChannel(channel)
  let refused = 0
  for (let i = 0; i < n; i++) {
    try {
      g.checkRate(sender, channel, limit, windowMs)
    } catch {
      refused++
    }
  }
  return refused
}

describe('IpcGuard lockout — legitimate bursts must not lock out the window', () => {
  it('a media-heavy burst past one channel’s rate limit leaves the window usable', () => {
    const g = guard()
    // 200 parallel whatsapp:download-media invokes against a 120/10s limit:
    // the shape of mounting a media-heavy group. 80 are refused — and NONE
    // of those refusals may count toward a lockout.
    const refused = hammer(g, 1, 'whatsapp:download-media', 200, 120)
    expect(refused).toBe(80)
    expect(g.lockedOutCount).toBe(0)
    expect(() => g.checkLockout(1)).not.toThrow()
    // Other channels keep working: the burst did not poison the sender.
    expect(() => g.checkRate(1, 'log:client', 300, 10_000)).not.toThrow()
  })

  it('rate bursts on several channels at once still do not lock out', () => {
    const g = guard()
    for (const channel of ['log:client', 'workspace:files-list', 'background:list']) {
      expect(hammer(g, 1, channel, 20, 5)).toBe(15)
    }
    expect(g.lockedOutCount).toBe(0)
    expect(() => g.checkLockout(1)).not.toThrow()
  })

  it('unregistered-channel denials still escalate to a lockout', () => {
    const g = guard()
    for (let i = 0; i < 10; i++) {
      expect(() => g.checkChannel(1, 'nope:channel')).toThrow(/not registered/)
    }
    expect(g.lockedOutCount).toBe(1)
    expect(() => g.checkLockout(1)).toThrow(/temporarily locked out/)
    // And the lockout clears: the window recovers once an admin resets it.
    g.resetLockouts()
    expect(g.lockedOutCount).toBe(0)
    expect(() => g.checkLockout(1)).not.toThrow()
  })

  it('ownership-mismatch denials still escalate to a lockout', () => {
    const g = guard()
    const claimed = 'code' as WorkspaceId
    const expected = 'assistant' as WorkspaceId
    for (let i = 0; i < 10; i++) {
      expect(() => g.checkOwnership(1, claimed, expected)).toThrow(/ownership mismatch/)
    }
    expect(g.lockedOutCount).toBe(1)
    expect(() => g.checkLockout(1)).toThrow(/temporarily locked out/)
  })
})
