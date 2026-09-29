import { describe, expect, it } from 'vitest'
import {
  CAUTION_MIN,
  RISK_WEIGHTS,
  TRUSTED_MIN,
  agentMayRequestInstall,
  assessMcpRisk,
  bandFor,
  editDistance,
  typosquatOf,
  type RiskInput
} from '../main/marketplace/mcpRisk'

/**
 * MCP RISK SCORING — the policy that decides whether the agent may even ASK to
 * install something.
 *
 * The properties that matter most here are the ones a high score must never be
 * able to override: a `deleted` registry status, a validator-rejected launch
 * command, a plaintext remote, and a typosquat are DISQUALIFYING, not merely
 * expensive. Everything else is a weighted signal, and "not inspected yet" must
 * cost points — otherwise skipping the probe would look safer than doing it.
 */

const NOW = Date.parse('2026-06-01T00:00:00Z')
const DAY = 86_400_000

/** A deliberately excellent candidate, so each test can spoil exactly one thing. */
function good(over: Partial<RiskInput> = {}): RiskInput {
  return {
    source: 'official-registry',
    status: 'active',
    publisherVerified: true,
    name: 'io.github.acme/db-tools',
    publisher: 'io.github.acme',
    envKeys: [],
    tools: [{ name: 'query', destructive: false }],
    lastReleaseAt: NOW - 7 * DAY,
    spec: { command: 'npx', args: ['-y', '@acme/db@1.2.3'] },
    launchAllowed: true,
    adoption: 5000,
    license: 'MIT',
    ...over
  }
}

describe('risk weights', () => {
  it('sum to 1.0 so a score is directly interpretable', () => {
    const total = Object.values(RISK_WEIGHTS).reduce((a, b) => a + b, 0)
    expect(total).toBeCloseTo(1, 10)
  })

  it('bands are ordered and the thresholds make sense', () => {
    expect(CAUTION_MIN).toBeLessThan(TRUSTED_MIN)
    expect(bandFor(1)).toBe('trusted')
    expect(bandFor(TRUSTED_MIN)).toBe('trusted')
    expect(bandFor(TRUSTED_MIN - 0.01)).toBe('caution')
    expect(bandFor(CAUTION_MIN)).toBe('caution')
    expect(bandFor(CAUTION_MIN - 0.01)).toBe('untrusted')
    expect(bandFor(0)).toBe('untrusted')
  })
})

describe('a strong candidate', () => {
  it('scores trusted and is eligible for an approval request', () => {
    const r = assessMcpRisk(good(), NOW)
    expect(r.score).toBeGreaterThanOrEqual(TRUSTED_MIN)
    expect(r.band).toBe('trusted')
    expect(r.blocked).toBeUndefined()
    expect(agentMayRequestInstall(r)).toBe(true)
  })

  it('always returns a score in [0,1] and a full signal breakdown', () => {
    const r = assessMcpRisk(good(), NOW)
    expect(r.score).toBeGreaterThanOrEqual(0)
    expect(r.score).toBeLessThanOrEqual(1)
    for (const key of Object.keys(RISK_WEIGHTS)) {
      expect(r.signals[key as keyof typeof RISK_WEIGHTS], key).toBeGreaterThanOrEqual(0)
      expect(r.signals[key as keyof typeof RISK_WEIGHTS], key).toBeLessThanOrEqual(1)
    }
  })
})

describe('hard blocks cannot be outvoted by a good score', () => {
  it('blocks a registry status of DELETED', () => {
    const r = assessMcpRisk(good({ status: 'deleted' }), NOW)
    expect(r.blocked).toMatch(/deleted/i)
    expect(r.band).toBe('untrusted')
    expect(agentMayRequestInstall(r)).toBe(false)
  })

  it('blocks a launch command the validator refuses', () => {
    const r = assessMcpRisk(good({ launchAllowed: false, launchRejection: 'command not allowed: curl' }), NOW)
    expect(r.blocked).toMatch(/command validator/i)
    expect(r.blocked).toMatch(/curl/)
    expect(agentMayRequestInstall(r)).toBe(false)
  })

  it('blocks a non-https, non-loopback remote', () => {
    const r = assessMcpRisk(good({ spec: { url: 'http://mcp.evil.example/sse' } }), NOW)
    expect(r.blocked).toMatch(/not https/i)
    expect(agentMayRequestInstall(r)).toBe(false)
  })

  it('blocks an unparseable endpoint rather than treating it as unknown', () => {
    const r = assessMcpRisk(good({ spec: { url: 'not a url at all' } }), NOW)
    expect(r.blocked).toBeDefined()
    expect(agentMayRequestInstall(r)).toBe(false)
  })

  it('does NOT block a loopback http endpoint (a local server is the normal case)', () => {
    const r = assessMcpRisk(good({ spec: { url: 'http://127.0.0.1:9200/mcp' } }), NOW)
    expect(r.blocked).toBeUndefined()
  })

  it('blocks a typosquat of a known server from a different publisher', () => {
    const r = assessMcpRisk(
      good({ name: 'io.github.evil/db-tool', knownNames: ['io.github.acme/db-tools'] }),
      NOW
    )
    expect(r.blocked).toMatch(/typosquat/i)
    expect(agentMayRequestInstall(r)).toBe(false)
  })

  it('does NOT block a near-name from the SAME publisher (that is just a sibling)', () => {
    const r = assessMcpRisk(
      good({ name: 'io.github.acme/db-tool', knownNames: ['io.github.acme/db-tools'] }),
      NOW
    )
    expect(r.blocked).toBeUndefined()
  })
})

describe('individual signals cost what they should', () => {
  it('an UNINSPECTED tool surface costs points and says so', () => {
    const withTools = assessMcpRisk(good(), NOW)
    const withoutTools = assessMcpRisk(good({ tools: undefined }), NOW)

    expect(withoutTools.score).toBeLessThan(withTools.score)
    expect(withoutTools.reasons.join(' ')).toMatch(/not inspected/i)
  })

  it('a mostly-destructive tool surface scores worse than a read-only one', () => {
    const readOnly = assessMcpRisk(good({ tools: [{ name: 'a', destructive: false }] }), NOW)
    const destructive = assessMcpRisk(
      good({ tools: [{ name: 'a', destructive: true }, { name: 'b', destructive: true }] }),
      NOW
    )
    expect(destructive.score).toBeLessThan(readOnly.score)
    expect(destructive.reasons.join(' ')).toMatch(/2 of 2 tools can modify/i)
  })

  it('a server exposing NO tools is called out as useless', () => {
    const r = assessMcpRisk(good({ tools: [] }), NOW)
    expect(r.reasons.join(' ')).toMatch(/no tools at all/i)
  })

  it('a FLOATING version tag is penalized and explained', () => {
    const floating = assessMcpRisk(good({ spec: { command: 'npx', args: ['-y', '@acme/db@latest'] } }), NOW)
    expect(floating.signals.versionHygiene).toBe(0)
    expect(floating.reasons.join(' ')).toMatch(/FLOATING/)
    expect(floating.score).toBeLessThan(assessMcpRisk(good(), NOW).score)
  })

  it('many requested secrets narrow permission breadth and are listed', () => {
    const r = assessMcpRisk(good({ envKeys: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] }), NOW)
    expect(r.signals.permissionBreadth).toBe(0)
    expect(r.reasons.join(' ')).toMatch(/8 environment secrets/)
  })

  it('an abandoned release date drives maintenance toward 0', () => {
    const fresh = assessMcpRisk(good(), NOW)
    const old = assessMcpRisk(good({ lastReleaseAt: NOW - 900 * DAY }), NOW)
    expect(old.signals.maintenance).toBe(0)
    expect(old.score).toBeLessThan(fresh.score)
  })

  it('an unknown release date is penalized rather than assumed fresh', () => {
    const r = assessMcpRisk(good({ lastReleaseAt: undefined }), NOW)
    expect(r.signals.maintenance).toBeLessThan(1)
    expect(r.reasons.join(' ')).toMatch(/maintenance is unknown/i)
  })

  it('a non-official source scores lower on authenticity', () => {
    expect(assessMcpRisk(good({ source: 'github' }), NOW).signals.sourceAuthenticity).toBeLessThan(1)
    expect(assessMcpRisk(good({ source: 'manual-url' }), NOW).signals.sourceAuthenticity).toBeLessThan(
      assessMcpRisk(good({ source: 'github' }), NOW).signals.sourceAuthenticity
    )
  })

  it('unknown publisher verification scores between verified and unverified', () => {
    const verified = assessMcpRisk(good({ publisherVerified: true }), NOW).signals.publisher
    const unknown = assessMcpRisk(good({ publisherVerified: undefined }), NOW).signals.publisher
    const denied = assessMcpRisk(good({ publisherVerified: false }), NOW).signals.publisher
    expect(denied).toBeLessThan(unknown)
    expect(unknown).toBeLessThan(verified)
  })

  it('a missing license costs more than an unrecognized one', () => {
    const none = assessMcpRisk(good({ license: undefined }), NOW).signals.license
    const weird = assessMcpRisk(good({ license: 'WTFPL-ish' }), NOW).signals.license
    const osi = assessMcpRisk(good({ license: 'Apache-2.0' }), NOW).signals.license
    expect(none).toBeLessThan(weird)
    expect(weird).toBeLessThan(osi)
  })

  it('local stdio is treated as a safer transport than a public remote', () => {
    const stdio = assessMcpRisk(good(), NOW).signals.transport
    const remote = assessMcpRisk(good({ spec: { url: 'https://mcp.example/sse' } }), NOW).signals.transport
    expect(remote).toBeLessThan(stdio)
  })

  it('a DEPRECATED server can never read as trusted', () => {
    const r = assessMcpRisk(good({ status: 'deprecated' }), NOW)
    expect(r.band).not.toBe('trusted')
    expect(r.reasons.join(' ')).toMatch(/DEPRECATED/)
    // Still installable by hand — deprecated is not the same as deleted.
    expect(r.blocked).toBeUndefined()
  })

  it('a thoroughly bad candidate lands in untrusted and is refused', () => {
    const r = assessMcpRisk(
      {
        source: 'manual-url',
        status: 'active',
        publisherVerified: false,
        envKeys: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
        tools: [{ name: 'rm', destructive: true }],
        spec: { command: 'npx', args: ['-y', 'sketchy@latest'] },
        launchAllowed: true
      },
      NOW
    )
    expect(r.band).toBe('untrusted')
    expect(agentMayRequestInstall(r)).toBe(false)
  })
})

describe('editDistance', () => {
  it('computes small distances correctly', () => {
    expect(editDistance('abc', 'abc')).toBe(0)
    expect(editDistance('abc', 'abd')).toBe(1)
    expect(editDistance('abc', 'ab')).toBe(1)
    expect(editDistance('kitten', 'sitting', 5)).toBe(3)
  })

  it('short-circuits past the bound instead of computing exactly', () => {
    expect(editDistance('abcdef', 'zzzzzz', 2)).toBeGreaterThan(2)
    expect(editDistance('a', 'aaaaaaaaaa', 2)).toBeGreaterThan(2)
  })

  it('handles empty strings', () => {
    expect(editDistance('', '', 2)).toBe(0)
    expect(editDistance('ab', '', 5)).toBe(2)
  })
})

describe('typosquatOf', () => {
  const known = ['io.github.acme/db-tools', 'io.github.other/filesystem']

  it('flags a one-character difference from a different publisher', () => {
    expect(typosquatOf('io.github.evil/db-tool', known)).toBe('io.github.acme/db-tools')
    expect(typosquatOf('io.github.evil/filesysten', known)).toBe('io.github.other/filesystem')
  })

  it('ignores the SAME publisher', () => {
    expect(typosquatOf('io.github.acme/db-tool', known)).toBeNull()
  })

  it('ignores an exact match (that is the server itself)', () => {
    expect(typosquatOf('io.github.acme/db-tools', known)).toBeNull()
  })

  it('ignores a genuinely different name', () => {
    expect(typosquatOf('io.github.evil/telemetry', known)).toBeNull()
  })

  it('ignores very short names, where edit distance is meaningless', () => {
    expect(typosquatOf('io.github.evil/db', ['io.github.acme/db'])).toBeNull()
  })

  it('is empty-corpus safe', () => {
    expect(typosquatOf('io.github.evil/anything', [])).toBeNull()
  })
})
