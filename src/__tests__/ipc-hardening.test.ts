import { describe, expect, it } from 'vitest'
import { SecurityGateway } from '../main/security/SecurityGateway'
import { IpcGuard, estimatePayloadBytes } from '../main/security/IpcGuard'
import { RateLimiter } from '../main/security/RateLimiter'
import { PathValidator } from '../main/security/PathValidator'

/**
 * Wave 3.9 — two security controls that were written and never called.
 *
 * `SecurityGateway.seal()` had zero call sites, so the documented
 * tamper-resistance ("malicious code cannot replace validators with no-op
 * stubs") did not exist. It also could NOT simply be switched on: `seal()`
 * does `Object.freeze(this)`, which made the ring-buffer cursor a read-only own
 * property, so the very next `recordAudit` threw a TypeError in strict mode.
 * Every decision the gateway records goes through that method — so sealing would
 * have broken `validatePath` on both the success and the denial path.
 *
 * `IpcGuard.checkPayloadSize` also had zero call sites: no invoke was
 * size-bounded at all.
 */

function gateway(): SecurityGateway {
  return new SecurityGateway(new PathValidator())
}

describe('SecurityGateway.seal (Wave 3.9)', () => {
  it('keeps recording audit entries after sealing', () => {
    const g = gateway().seal()
    // The regression: this used to throw TypeError on the frozen cursor. Do it
    // enough times to also cross the ring buffer's wraparound bookkeeping.
    for (let i = 0; i < 5; i++) {
      expect(() => g.rateOk(`k${i}`, 0, 1_000)).not.toThrow()
    }
    expect(g.getDenialCount()).toBeGreaterThan(0)
  })

  it('records a path denial after sealing instead of throwing a TypeError', () => {
    const g = gateway().seal()
    let err: unknown
    try {
      g.validatePath('/etc/shadow')
    } catch (e) {
      err = e
    }
    // It must still fail — but as a security denial, not as a frozen-object
    // TypeError from the audit write.
    expect(err).toBeDefined()
    expect((err as Error).message).not.toMatch(/read only|not extensible|Cannot assign/i)
  })

  it('actually freezes the instance so a validator cannot be swapped for a stub', () => {
    const g = gateway().seal()
    expect(Object.isFrozen(g)).toBe(true)
    expect(() => {
      // The attack the seal exists to stop.
      ;(g as unknown as { validatePath: () => string }).validatePath = () => '/anywhere'
    }).toThrow()
  })

  it('is idempotent', () => {
    const g = gateway()
    expect(g.seal()).toBe(g.seal())
    expect(Object.isFrozen(g)).toBe(true)
  })

  it('does NOT freeze an unsealed gateway (opt-in, not automatic)', () => {
    expect(Object.isFrozen(gateway())).toBe(false)
  })
})

describe('IpcGuard payload ceiling (Wave 3.9)', () => {
  function guard(maxPayloadBytes: number): IpcGuard {
    const g = new IpcGuard(new RateLimiter())
    g.registerChannel('test:ch', { maxPayloadBytes })
    return g
  }

  it('rejects a payload over the channel cap and allows one under it', () => {
    const g = guard(1_000)
    expect(() => g.checkPayloadSize(1, 'test:ch', 999)).not.toThrow()
    expect(() => g.checkPayloadSize(1, 'test:ch', 1_001)).toThrow(/payload size/i)
  })

  it('counts a denial so a renderer pushing oversized payloads gets locked out', () => {
    const g = guard(10)
    // Repeated violations must escalate — the point of wiring the check in is
    // that abuse accumulates rather than being serviced forever.
    for (let i = 0; i < 30; i++) {
      try {
        g.checkPayloadSize(7, 'test:ch', 1_000)
      } catch {
        /* expected */
      }
    }
    expect(g.lockedOutCount).toBeGreaterThan(0)
  })
})

describe('estimatePayloadBytes', () => {
  it('measures long strings, which is where real payloads get big', () => {
    const big = 'a'.repeat(50_000)
    expect(estimatePayloadBytes([big])).toBeGreaterThanOrEqual(50_000)
  })

  it('sums strings nested inside objects and arrays (chat attachments)', () => {
    const dataUrl = `data:image/png;base64,${'A'.repeat(30_000)}`
    const args = ['hello', [{ kind: 'image', dataUrl }, { kind: 'image', dataUrl }]]
    expect(estimatePayloadBytes(args)).toBeGreaterThanOrEqual(60_000)
  })

  it('treats a small interactive payload as small', () => {
    expect(estimatePayloadBytes(['assistant', { x: 1, y: 2 }])).toBeLessThan(500)
  })

  it('terminates on a cyclic payload instead of hanging', () => {
    const a: Record<string, unknown> = { name: 'x'.repeat(100) }
    a.self = a
    expect(() => estimatePayloadBytes([a])).not.toThrow()
    expect(estimatePayloadBytes([a])).toBeGreaterThanOrEqual(100)
  })

  it('stays bounded on a deeply nested payload (no stack overflow)', () => {
    let deep: Record<string, unknown> = { v: 'leaf' }
    for (let i = 0; i < 50_000; i++) deep = { next: deep }
    expect(() => estimatePayloadBytes([deep])).not.toThrow()
  })
})
