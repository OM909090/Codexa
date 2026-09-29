import { describe, expect, it } from 'vitest'
import { assertPublicHost, SafeFetchError } from '../main/security/SafeFetch'

/**
 * SSRF — IPv6 SPELLING BYPASSES
 * ────────────────────────────
 * `assertPublicHost` is the single choke point that stops the agent's fetch/
 * download paths from being aimed at the owner's own machine or at a cloud
 * metadata endpoint. Its IPv6 branch compared STRING PREFIXES:
 *
 *     if (addr === '::1' || addr === '::') …
 *     if (addr.startsWith('fe80')) …
 *     const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr)
 *
 * IPv6 has many spellings of the same address, so that let through:
 *   • `0:0:0:0:0:0:0:1` — loopback, but not the literal string `::1`
 *   • `::ffff:a9fe:a9fe` — 169.254.169.254 (cloud metadata) in HEX rather than
 *     dotted notation, which the regex above requires
 *   • `::ffff:7f00:1`, `::7f00:1` — loopback via v4-mapped/v4-compatible hex
 *   • `64:ff9b::7f00:1` — NAT64; a translator turns it into a plain v4 connection
 *   • `2002:7f00:1::` — 6to4
 *   • `fec0::`, `feb0::` — link-local is fe80::/10 (fe80–febf), not the `fe80` prefix
 *
 * These call the REAL function (no network: an IP literal short-circuits before
 * DNS), so a spelling that is not blocked here is a live SSRF vector.
 */

/** Did the host get rejected as SSRF? */
async function blocked(host: string): Promise<boolean> {
  try {
    await assertPublicHost(host)
    return false
  } catch (err) {
    // Must be the SSRF classification specifically, not an incidental throw.
    return err instanceof SafeFetchError && err.code === 'ssrf'
  }
}

describe('assertPublicHost — IPv6 loopback, every spelling', () => {
  for (const host of [
    '::1',
    '0:0:0:0:0:0:0:1',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '::0:1',
    '0::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1', // same address, hex notation — previously allowed
    '::7f00:1' // IPv4-compatible form — previously allowed
  ]) {
    it(`blocks ${host}`, async () => {
      expect(await blocked(host)).toBe(true)
    })
  }
})

describe('assertPublicHost — cloud metadata endpoint (169.254.169.254)', () => {
  for (const host of [
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe', // hex spelling — the bypass that reaches instance credentials
    '::a9fe:a9fe',
    '64:ff9b::a9fe:a9fe', // NAT64
    '2002:a9fe:a9fe::' // 6to4
  ]) {
    it(`blocks ${host}`, async () => {
      expect(await blocked(host)).toBe(true)
    })
  }

  it('blocks the bare v4 metadata address too (unchanged)', async () => {
    expect(await blocked('169.254.169.254')).toBe(true)
  })
})

describe('assertPublicHost — private v4 ranges reached through IPv6', () => {
  for (const host of [
    '::ffff:10.0.0.5',
    '::ffff:a00:5', // 10.0.0.5 in hex
    '::ffff:192.168.1.1',
    '::ffff:c0a8:101',
    '::ffff:172.16.0.1',
    '::ffff:ac10:1',
    '64:ff9b::c0a8:101', // NAT64 → 192.168.1.1
    '2002:c0a8:101::' // 6to4 → 192.168.1.1
  ]) {
    it(`blocks ${host}`, async () => {
      expect(await blocked(host)).toBe(true)
    })
  }
})

describe('assertPublicHost — link-local, unique-local, multicast, reserved', () => {
  for (const host of [
    'fe80::1',
    'febf::1', // still fe80::/10 — the `startsWith('fe80')` check missed this
    'fea0::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '100::1', // discard-only prefix
    '::' // unspecified
  ]) {
    it(`blocks ${host}`, async () => {
      expect(await blocked(host)).toBe(true)
    })
  }
})

describe('assertPublicHost — malformed input fails CLOSED', () => {
  for (const host of [':::1', '1:2:3:4:5:6:7', '1:2:3:4:5:6:7:8:9', 'gggg::1', '::ffff:999.1.1.1']) {
    it(`rejects ${host}`, async () => {
      // Either SSRF-blocked (parsed as unsafe) or refused earlier — never allowed
      // through as a public host. `net.isIP` rejects most of these, in which case
      // the DNS path runs and fails; the contract asserted here is only that the
      // call does not RESOLVE to "safe".
      let allowed = false
      try {
        await assertPublicHost(host)
        allowed = true
      } catch {
        allowed = false
      }
      expect(allowed).toBe(false)
    })
  }
})

describe('assertPublicHost — genuinely public IPv6 still passes', () => {
  // Isolation must not become a blanket deny: real addresses have to work.
  for (const host of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808']) {
    it(`allows ${host}`, async () => {
      await expect(assertPublicHost(host)).resolves.toBe(host.toLowerCase())
    })
  }

  it('allows a public v4 literal', async () => {
    await expect(assertPublicHost('1.1.1.1')).resolves.toBe('1.1.1.1')
  })

  it('honours the explicit allow-list without pinning', async () => {
    await expect(assertPublicHost('localhost', new Set(['localhost']))).resolves.toBeNull()
  })
})
