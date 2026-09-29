import { describe, expect, it } from 'vitest'
import { coerceList, coerceStringList } from '../main/agent/tools/argShapes'
import { ToolRegistry } from '../main/agent/tools/ToolRegistry'
import { createSwarmTools, normalizeSpecs } from '../main/agent/tools/builtin/SwarmTools'
import type { ISwarmService } from '../main/contracts'

/**
 * Tool arguments arrive as JSON the MODEL wrote, and models routinely
 * double-encode a nested value: a parameter declared `type: 'array'` shows up as
 * a JSON *string* of that array. This was a real, reproduced failure — a
 * `swarm_dispatch` whose `agents` was `"[{\"role\":...,\"task\":...}]"` was
 * rejected with "Provide `agents` as a non-empty array", which reads to the model
 * as "you sent nothing" when it had in fact sent a complete, unambiguous list.
 *
 * Two properties are pinned here:
 *
 *   1. RECOVERABLE ENCODING SLIPS ARE ABSORBED. The runtime parses what the model
 *      meant instead of spending a round-trip teaching it JSON. Genuinely
 *      unusable input still fails, so this is tolerance, not guessing.
 *   2. EVERY READER OF AN ARGUMENT AGREES. `destructiveFor` and the executor read
 *      `agents` through the same coercion. If only the executor tolerated the
 *      string form, a double-encoded list carrying `write`/`shell` would launch a
 *      file-editing swarm with NO approval prompt — the tolerance fix would have
 *      opened a permission hole.
 */

function registry(): ToolRegistry {
  const swarm = {
    map: async () => [],
    repoMap: () => 'map',
    dispatch: async () => 'report'
  } as unknown as ISwarmService
  const reg = new ToolRegistry()
  reg.registerAll(createSwarmTools(swarm))
  return reg
}

describe('coerceList', () => {
  it('returns a real array untouched', () => {
    const arr = [{ a: 1 }, { b: 2 }]
    expect(coerceList(arr)).toBe(arr)
  })

  it('parses a JSON-encoded array — the double-encoding models actually send', () => {
    const raw = '[{"role":"R","task":"t"}]'
    expect(coerceList(raw)).toEqual([{ role: 'R', task: 't' }])
  })

  it('tolerates surrounding whitespace and newlines', () => {
    expect(coerceList('\n  [{"role":"R"}]  \n')).toEqual([{ role: 'R' }])
  })

  it('wraps a single bare object into a one-element list', () => {
    expect(coerceList({ role: 'R', task: 't' })).toEqual([{ role: 'R', task: 't' }])
  })

  it('parses a JSON-encoded single object and wraps it', () => {
    expect(coerceList('{"role":"R","task":"t"}')).toEqual([{ role: 'R', task: 't' }])
  })

  it('unwraps a declared wrapper key', () => {
    expect(coerceList({ agents: [{ task: 't' }] }, ['agents'])).toEqual([{ task: 't' }])
  })

  it('unwraps a wrapper key whose value is itself stringified', () => {
    expect(coerceList({ agents: '[{"task":"t"}]' }, ['agents'])).toEqual([{ task: 't' }])
  })

  it('returns empty for an unparseable JSON-shaped string rather than throwing', () => {
    expect(coerceList('[{"role": broken')).toEqual([])
  })

  it('returns empty for prose, and does not treat it as a parse failure', () => {
    // A sentence where a list belongs is a different mistake; it must not become
    // a one-element list of garbage.
    expect(coerceList('I will launch two agents')).toEqual([])
  })

  it('returns empty for null, undefined, numbers and empty strings', () => {
    expect(coerceList(null)).toEqual([])
    expect(coerceList(undefined)).toEqual([])
    expect(coerceList(7)).toEqual([])
    expect(coerceList('   ')).toEqual([])
  })
})

describe('coerceStringList', () => {
  it('keeps a clean string array, trimming and dropping blanks', () => {
    expect(coerceStringList([' read ', '', 'web'])).toEqual(['read', 'web'])
  })

  it('parses a JSON-encoded string array', () => {
    expect(coerceStringList('["read","web"]')).toEqual(['read', 'web'])
  })

  it('accepts a comma-separated scalar, the other shape models reach for', () => {
    expect(coerceStringList('read, search, web')).toEqual(['read', 'search', 'web'])
  })

  it('treats a lone bare word as a single entry', () => {
    expect(coerceStringList('read')).toEqual(['read'])
  })

  it('drops non-strings inside the array', () => {
    expect(coerceStringList(['read', 3, null, 'web'])).toEqual(['read', 'web'])
  })

  it('bounds the result by the supplied limit', () => {
    const many = Array.from({ length: 40 }, (_, i) => `c${i}`)
    expect(coerceStringList(many, 8)).toHaveLength(8)
  })
})

describe('normalizeSpecs tolerates the shapes models actually send', () => {
  /** The exact payload from the reproduced failure, trimmed. */
  const stringified =
    '[{"capabilities":["read","search","web"],"id":"infosys-research","role":"Infosys researcher","task":"Research Infosys salary bands and cite sources."}]'

  it('accepts a JSON-encoded agents list', () => {
    const specs = normalizeSpecs(stringified)
    expect(specs).toHaveLength(1)
    expect(specs[0]?.id).toBe('infosys-research')
    expect(specs[0]?.role).toBe('Infosys researcher')
    expect(specs[0]?.task).toMatch(/Research Infosys/)
    expect(specs[0]?.capabilities).toEqual(['read', 'search', 'web'])
  })

  it('accepts a single bare agent object', () => {
    const specs = normalizeSpecs({ role: 'R', task: 't' })
    expect(specs).toHaveLength(1)
    expect(specs[0]?.role).toBe('R')
  })

  it('accepts stringified nested capabilities and dependsOn', () => {
    const specs = normalizeSpecs([
      { id: 'a', role: 'A', task: 'ta' },
      { role: 'B', task: 'tb', dependsOn: '["a"]', capabilities: '["read","write"]' }
    ])
    expect(specs[1]?.dependsOn).toEqual(['a'])
    expect(specs[1]?.capabilities).toEqual(['read', 'write'])
  })

  it('still drops unknown capabilities when they arrive stringified', () => {
    // Tolerating the ENCODING must not tolerate the CONTENT: `sudo` is not a
    // capability and must not survive a trip through the string form.
    const specs = normalizeSpecs('[{"role":"R","task":"t","capabilities":["read","sudo","write"]}]')
    expect(specs[0]?.capabilities).toEqual(['read', 'write'])
  })

  it('still returns empty for genuinely unusable input', () => {
    expect(normalizeSpecs('not json at all')).toEqual([])
    expect(normalizeSpecs('[{"role":"R"}]')).toEqual([]) // no task
    expect(normalizeSpecs(undefined)).toEqual([])
  })

  it('caps a stringified list at 8 agents like an array one', () => {
    const many = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ role: `R${i}`, task: `t${i}` })))
    expect(normalizeSpecs(many)).toHaveLength(8)
  })
})

describe('destructiveness survives the string form', () => {
  it('flags a stringified agents list granting write', () => {
    const agents = '[{"role":"Fixer","task":"fix it","capabilities":["read","write"]}]'
    expect(registry().isDestructive('swarm_dispatch', { agents })).toBe(true)
  })

  it('flags a stringified agents list granting shell', () => {
    const agents = '[{"role":"Tester","task":"run tests","capabilities":["read","shell"]}]'
    expect(registry().isDestructive('swarm_dispatch', { agents })).toBe(true)
  })

  it('flags a stringified list whose nested capabilities are ALSO stringified', () => {
    const agents = '[{"role":"Fixer","task":"fix it","capabilities":"[\\"write\\"]"}]'
    expect(registry().isDestructive('swarm_dispatch', { agents })).toBe(true)
  })

  it('still reports read-only string forms as non-destructive', () => {
    const agents = '[{"role":"Reader","task":"read it","capabilities":["read","search"]}]'
    const reg = registry()
    expect(reg.isDestructive('swarm_dispatch', { agents })).toBe(false)
    expect(reg.approvalReason('swarm_dispatch', { agents })).toBeUndefined()
  })

  it('explains the consequence for a stringified mutating swarm', () => {
    const agents = '[{"role":"Fixer","task":"fix it","capabilities":["write"]}]'
    expect(registry().approvalReason('swarm_dispatch', { agents })).toMatch(/EDIT files/)
  })
})

describe('swarm_dispatch error text', () => {
  async function dispatchWith(agents: unknown): Promise<string> {
    const swarm = {
      map: async () => [],
      repoMap: () => 'map',
      dispatch: async () => 'report'
    } as unknown as ISwarmService
    const tool = createSwarmTools(swarm).find((t) => t.name === 'swarm_dispatch')
    if (!tool) throw new Error('swarm_dispatch not registered')
    const res = await tool.run({ __taskId: 't1', agents }, new AbortController().signal)
    return res.text
  }

  it('distinguishes "nothing usable arrived" from "entries had no task"', async () => {
    // Entries present but taskless: telling the model to "provide a non-empty
    // array" makes it re-send the same list. Name the real defect instead.
    expect(await dispatchWith([{ role: 'R' }, { role: 'S' }])).toMatch(/2 agent entries but none had a `task`/)
    expect(await dispatchWith('nonsense')).toMatch(/non-empty array/)
  })

  it('dispatches successfully when agents arrived as a JSON string', async () => {
    const text = await dispatchWith('[{"role":"R","task":"t"}]')
    expect(text).toBe('report')
    expect(text).not.toMatch(/non-empty array/)
  })
})
