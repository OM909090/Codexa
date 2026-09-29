import { describe, expect, it } from 'vitest'
import type { KgNode, KgSource } from '@shared/ipc'
import {
  bestTier,
  evidenceParts,
  halfLifeDaysFor,
  renderProvenance,
  sourceTierOf,
  stalenessOf
} from '../main/knowledge/evidence'

const DAY = 86_400_000
const NOW = 1_800_000_000_000

function node(over: Partial<KgNode> = {}): KgNode {
  return {
    id: 'n1',
    type: 'fact',
    name: 'BrowserOS MCP endpoint = 127.0.0.1:9200',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...over
  }
}

function source(over: Partial<KgSource> = {}): KgSource {
  return { sourceKind: 'message', sourceRef: 'm1', createdAt: NOW, ...over }
}

describe('source tiers', () => {
  it('ranks direct observation above owner assertion above chat above contact', () => {
    expect(sourceTierOf('tool_call').tier).toBe(0)
    expect(sourceTierOf('project').tier).toBe(0)
    expect(sourceTierOf('owner').tier).toBe(1)
    expect(sourceTierOf('memory').tier).toBe(1)
    expect(sourceTierOf('message').tier).toBe(2)
    expect(sourceTierOf('session').tier).toBe(2)
    expect(sourceTierOf('contact').tier).toBe(3)
  })

  it('weights are monotonically decreasing with tier', () => {
    const t = [0, 1, 2, 3].map((n) => {
      const kinds = ['tool_call', 'owner', 'message', 'contact'] as const
      return sourceTierOf(kinds[n]!).weight
    })
    expect(t).toEqual([...t].sort((a, b) => b - a))
    for (const w of t) expect(w).toBeGreaterThan(0)
  })

  it('an unknown kind fails toward LESS trust, never observation', () => {
    // Safe direction: a source we do not recognise must not be promoted to
    // "the agent observed this".
    const t = sourceTierOf('something-new')
    expect(t.tier).toBeGreaterThan(0)
    expect(t.weight).toBeLessThan(1)
  })

  it('takes the STRONGEST tier so chatter cannot outvote one real observation', () => {
    const sources = [source(), source(), source(), source({ sourceKind: 'tool_call' })]
    expect(bestTier(sources)?.tier).toBe(0)
  })

  it('returns null when there is no provenance', () => {
    expect(bestTier([])).toBeNull()
  })
})

describe('staleness', () => {
  it('rots config-shaped facts fastest', () => {
    expect(halfLifeDaysFor(node({ type: 'file' }))).toBe(14)
    expect(halfLifeDaysFor(node({ type: 'url' }))).toBe(14)
    expect(halfLifeDaysFor(node({ type: 'tool' }))).toBe(14)
    expect(halfLifeDaysFor(node({ type: 'person' }))).toBe(365)
  })

  it('never marks a recorded decision stale', () => {
    // A past decision stays true as a HISTORICAL fact; supersession is tracked
    // separately by invalidated_at, not by decay.
    expect(halfLifeDaysFor(node({ type: 'decision' }))).toBeNull()
    expect(stalenessOf(node({ type: 'decision', updatedAt: NOW - 900 * DAY }), NOW).stale).toBe(false)
  })

  it('treats a learned preference as long-lived, not config-lived', () => {
    expect(halfLifeDaysFor(node({ type: 'fact', props: { userPattern: true } }))).toBe(180)
    expect(halfLifeDaysFor(node({ type: 'topic', props: { interest: true } }))).toBe(180)
  })

  it('flags a file fact stale past its half-life but not before', () => {
    expect(stalenessOf(node({ type: 'file', updatedAt: NOW - 10 * DAY }), NOW).stale).toBe(false)
    expect(stalenessOf(node({ type: 'file', updatedAt: NOW - 20 * DAY }), NOW).stale).toBe(true)
  })

  it('never reports a negative age for a future timestamp', () => {
    expect(stalenessOf(node({ updatedAt: NOW + 5 * DAY }), NOW).ageDays).toBe(0)
  })
})

describe('evidence rendering', () => {
  it('adds NOTHING for a fresh, confident, single-mention node', () => {
    // Token discipline: the common case must cost exactly what it did before.
    expect(evidenceParts(node(), NOW)).toEqual([])
  })

  it('omits confidence at/above the default but shows it below', () => {
    expect(evidenceParts(node({ confidence: 1 }), NOW)).toEqual([])
    expect(evidenceParts(node({ confidence: 0.95 }), NOW)).toEqual([])
    expect(evidenceParts(node({ confidence: 0.65 }), NOW)).toContain('conf 0.65')
  })

  it('surfaces staleness with the age', () => {
    const parts = evidenceParts(node({ type: 'file', updatedAt: NOW - 18 * DAY }), NOW)
    expect(parts).toContain('stale 18d')
  })

  it('shows plain age when old but not stale', () => {
    const parts = evidenceParts(node({ type: 'person', updatedAt: NOW - 30 * DAY }), NOW)
    expect(parts).toContain('30d')
    expect(parts.some((p) => p.startsWith('stale'))).toBe(false)
  })

  it('shows corroboration only when seen more than once', () => {
    expect(evidenceParts(node({ mentionCount: 1 }), NOW)).not.toContain('\u00d74')
    expect(evidenceParts(node({ mentionCount: 4 }), NOW)).toContain('\u00d74')
  })

  it('renders the BrowserOS example the fabric was designed around', () => {
    // A config fact, read from a file 18 days ago, moderate confidence: the model
    // must be able to see all three of those things.
    const stale = node({ type: 'file', confidence: 0.6, updatedAt: NOW - 18 * DAY, mentionCount: 3 })
    expect(evidenceParts(stale, NOW).join(' · ')).toBe('conf 0.60 · stale 18d · \u00d73')
  })
})

describe('provenance rendering', () => {
  it('is empty without sources (and on external surfaces, which get none)', () => {
    expect(renderProvenance([])).toBe('')
  })

  it('prefers the concrete artifact over the tool name for a tool_call', () => {
    const out = renderProvenance([
      source({ sourceKind: 'tool_call', sourceRef: 'read_file', quote: 'src/main/browser/BrowserOsEngine.ts' })
    ])
    expect(out).toContain('src/main/browser/BrowserOsEngine.ts')
    expect(out).toContain('observed')
    expect(out).not.toContain('read_file')
  })

  it('leads with the strongest source', () => {
    const out = renderProvenance([
      source({ sourceKind: 'contact', sourceRef: 'jid@s.whatsapp.net' }),
      source({ sourceKind: 'tool_call', sourceRef: 'read_file', quote: 'config.ts' })
    ])
    expect(out.indexOf('config.ts')).toBeLessThan(out.indexOf('jid@s.whatsapp.net'))
  })

  it('labels each source by how direct it was', () => {
    expect(renderProvenance([source({ sourceKind: 'owner', sourceRef: 'owner.json' })])).toContain('owner-stated')
    expect(renderProvenance([source({ sourceKind: 'message', sourceRef: 'm7' })])).toContain('from chat')
    expect(renderProvenance([source({ sourceKind: 'contact', sourceRef: 'j' })])).toContain('contact-stated')
  })

  it('bounds the ref list and reports the remainder', () => {
    const many = Array.from({ length: 9 }, (_, i) => source({ sourceRef: `m${i}` }))
    const out = renderProvenance(many, 3)
    expect(out).toContain('+6 more')
  })

  it('dedupes identical refs', () => {
    const out = renderProvenance([
      source({ sourceKind: 'message', sourceRef: 'same' }),
      source({ sourceKind: 'message', sourceRef: 'same' })
    ])
    expect(out.match(/same/g)).toHaveLength(1)
  })

  it('skips blank refs rather than emitting an empty citation', () => {
    expect(renderProvenance([source({ sourceRef: '   ' })])).toBe('')
  })
})
