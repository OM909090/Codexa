import { describe, expect, it } from 'vitest'
import type { Episode, KgNode } from '../shared/ipc'
import type { WorkspaceId } from '../shared/types'
import { KnowledgeGateway } from '../main/knowledge/KnowledgeGateway'
import type {
  IEpisodeService,
  IKnowledgeService,
  IProfileService,
  IRecipeService,
  KgSearchHit,
  KnowledgeSearchOptions,
  ProfileEntry,
  ProfileEntryKind,
  RecipeSummary
} from '../main/contracts'

/**
 * THE KNOWLEDGE GATEWAY — cross-store recall.
 *
 * What these lock down:
 *   • all four tiers are actually reachable (three of them were PUSH-only);
 *   • one comparable score orders them (a relevant recipe can outrank a
 *     barely-relevant graph node, and vice versa);
 *   • the same item held by two tiers collapses instead of spending the agent's
 *     attention twice;
 *   • "found nothing" and "could not look" stay DISTINGUISHABLE;
 *   • an external surface cannot read owner-only stores or a sibling contact's
 *     episodes — the gateway must not be a weaker boundary than the stores.
 */

const DAY = 86_400_000

function node(over: Partial<KgNode> & { id: string; name: string }): KgNode {
  return {
    type: 'fact',
    summary: '',
    scope: 'global',
    ownerPrivate: false,
    confidence: 0.9,
    mentionCount: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over
  } as KgNode
}

function episode(over: Partial<Episode> & { id: string; goal: string }): Episode {
  const now = Date.now()
  return {
    workspace: 'code' as WorkspaceId,
    scope: 'code',
    startedAt: now - 1000,
    endedAt: now,
    outcome: 'end_turn',
    stepCount: 4,
    toolsUsed: [],
    filesTouched: [],
    errors: [],
    summary: '',
    createdAt: now,
    ...over
  } as Episode
}

/** Records what each store was asked, so scope enforcement can be asserted. */
class Spy {
  searchCalls: KnowledgeSearchOptions[] = []
  recentCalls: Array<WorkspaceId | undefined> = []
  recipeCalls = 0
  profileCalls: ProfileEntryKind[] = []
}

function makeKnowledge(spy: Spy, nodes: KgNode[]): IKnowledgeService {
  return {
    async searchSemantic(_q: string, opts: KnowledgeSearchOptions = {}): Promise<KgNode[]> {
      spy.searchCalls.push(opts)
      // Mirror the real service's privacy gate so the double can't hide a leak.
      return nodes.filter((n) => (opts.allowPrivate ? true : !n.ownerPrivate))
    },
    search: () => [],
    graph: () => ({ graph: { nodes: [], edges: [] }, stats: {} }) as never,
    node: () => null,
    reindex: async () => ({}) as never,
    reindexIfBehind: async () => {},
    contextFor: () => ''
  } as unknown as IKnowledgeService
}

function makeEpisodes(spy: Spy, eps: Episode[]): IEpisodeService {
  return {
    record: () => {},
    recent(workspace: WorkspaceId | undefined, limit: number): Episode[] {
      spy.recentCalls.push(workspace)
      return (workspace ? eps.filter((e) => e.workspace === workspace) : eps).slice(0, limit)
    },
    experienceFor: () => '',
    dispose: () => {}
  }
}

function makeRecipes(spy: Spy, list: RecipeSummary[]): IRecipeService {
  return {
    save: () => ({}) as RecipeSummary,
    list: () => {
      spy.recipeCalls += 1
      return list
    },
    get: () => null,
    markUsed: () => {},
    contextFor: () => ''
  }
}

function makeProfile(spy: Spy, rows: ProfileEntry[]): IProfileService {
  return {
    recordCommand: () => {},
    addCodingStyle: () => {},
    contextFor: () => '',
    entries(kind: ProfileEntryKind): ProfileEntry[] {
      spy.profileCalls.push(kind)
      return rows.filter((r) => r.kind === kind)
    }
  }
}

describe('KnowledgeGateway.recall — cross-store fan-out', () => {
  it('reaches all four tiers, not just the knowledge graph', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [node({ id: 'n1', name: 'kokoro', type: 'tool', summary: 'local tts engine' })]),
      makeEpisodes(spy, [episode({ id: 'e1', goal: 'wire up kokoro voice', summary: 'installed kokoro' })]),
      makeRecipes(spy, [{ name: 'kokoro setup', description: 'install kokoro', tags: [], steps: 3, useCount: 2 }]),
      makeProfile(spy, [{ kind: 'command', text: 'npm run kokoro', count: 5 }])
    )

    const res = await gw.recall('kokoro', { workspace: 'code' as WorkspaceId, limit: 20 })
    const stores = new Set(res.items.map((i) => i.store))

    expect(stores).toEqual(new Set(['knowledge', 'experience', 'recipe', 'profile']))
    expect(res.unavailableStores).toEqual([])
    expect(res.emptyStores).toEqual([])
  })

  it('scores every store on ONE comparable scale (a relevant recipe can outrank an irrelevant node)', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      // A node with NO token overlap with the query.
      makeKnowledge(spy, [node({ id: 'n1', name: 'unrelated thing', summary: 'nothing to do with it' })]),
      makeEpisodes(spy, []),
      makeRecipes(spy, [{ name: 'deploy webserver', description: 'ship it', tags: [], steps: 5, useCount: 9 }]),
      makeProfile(spy, [])
    )

    const res = await gw.recall('deploy webserver', { workspace: 'code' as WorkspaceId })

    expect(res.items[0]?.store).toBe('recipe')
    expect(res.items[0]?.name).toBe('deploy webserver')
    // Scores are normalized [0,1] regardless of which store produced them.
    for (const item of res.items) {
      expect(item.score).toBeGreaterThanOrEqual(0)
      expect(item.score).toBeLessThanOrEqual(1)
    }
    expect(res.items[0]!.score).toBeGreaterThan(res.items[1]!.score)
  })

  it('collapses the SAME item held by two tiers and records the corroboration', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [node({ id: 'n1', name: 'Kokoro Setup', summary: 'the tts install' })]),
      makeEpisodes(spy, []),
      // Same thing, different casing/punctuation — must collapse.
      makeRecipes(spy, [{ name: 'kokoro-setup', description: 'install it', tags: [], steps: 3, useCount: 1 }]),
      makeProfile(spy, [])
    )

    const res = await gw.recall('kokoro setup', { workspace: 'code' as WorkspaceId })

    expect(res.items).toHaveLength(1)
    const [only] = res.items
    // The higher-scoring copy survives; the other tier is recorded, not lost.
    expect(only!.alsoIn).toBeDefined()
    expect(only!.alsoIn).not.toContain(only!.store)
    expect(new Set([only!.store, ...(only!.alsoIn ?? [])])).toEqual(new Set(['knowledge', 'recipe']))
  })

  it('decorates knowledge items with followable ids and evidence', async () => {
    const spy = new Spy()
    const stale = Date.now() - 400 * DAY
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [
        node({ id: 'n1', name: 'browseros endpoint', type: 'url', confidence: 0.6, updatedAt: stale, mentionCount: 3 })
      ]),
      null,
      null,
      null
    )

    const res = await gw.recall('browseros endpoint', { workspace: 'code' as WorkspaceId })
    const [item] = res.items

    expect(item!.followable).toBe(true)
    expect(item!.ref).toBe('n1')
    expect(item!.evidence).toContain('id: n1')
    expect(item!.evidence).toContain('conf 0.60')
    // A 400-day-old url fact is far past its 14-day half-life.
    expect(item!.evidence).toContain('stale')
    expect(item!.evidence).toContain('\u00d73')
  })

  it('marks an episode with its outcome and does not pretend a failure is followable', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      null,
      makeEpisodes(spy, [episode({ id: 'e1', goal: 'publish the release', outcome: 'error', stepCount: 9 })]),
      null,
      null
    )

    const res = await gw.recall('publish the release', { workspace: 'code' as WorkspaceId })
    const [item] = res.items

    expect(item!.store).toBe('experience')
    expect(item!.evidence).toContain('episode')
    expect(item!.evidence).toContain('FAILED')
    expect(item!.followable).toBe(false)
  })
})

describe('KnowledgeGateway.recall — evidence of absence vs absence of evidence', () => {
  it('reports a queried-but-empty store as EMPTY', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(makeKnowledge(spy, []), makeEpisodes(spy, []), makeRecipes(spy, []), makeProfile(spy, []))

    const res = await gw.recall('anything', { workspace: 'code' as WorkspaceId })

    expect(res.items).toEqual([])
    expect(new Set(res.emptyStores)).toEqual(new Set(['knowledge', 'experience', 'recipe', 'profile']))
    expect(res.unavailableStores).toEqual([])
  })

  it('reports an unwired store as UNAVAILABLE, never as empty', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(makeKnowledge(spy, []), null, null, null)

    const res = await gw.recall('anything', { workspace: 'code' as WorkspaceId })

    expect(res.emptyStores).toEqual(['knowledge'])
    expect(new Set(res.unavailableStores)).toEqual(new Set(['experience', 'recipe', 'profile']))
  })

  it('reports a store that THREW as unavailable rather than silently empty', async () => {
    const spy = new Spy()
    const exploding: IRecipeService = {
      save: () => ({}) as RecipeSummary,
      list: () => {
        throw new Error('db gone')
      },
      get: () => null,
      markUsed: () => {},
      contextFor: () => ''
    }
    const gw = new KnowledgeGateway(makeKnowledge(spy, [node({ id: 'n1', name: 'kokoro' })]), null, exploding, null)

    const res = await gw.recall('kokoro', { workspace: 'code' as WorkspaceId })

    // The healthy store still answered — one bad tier must not sink recall.
    expect(res.items.map((i) => i.store)).toEqual(['knowledge'])
    expect(res.unavailableStores).toContain('recipe')
    expect(res.emptyStores).not.toContain('recipe')
  })

  it('honors an explicit store filter', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [node({ id: 'n1', name: 'kokoro' })]),
      makeEpisodes(spy, [episode({ id: 'e1', goal: 'kokoro run' })]),
      makeRecipes(spy, [{ name: 'kokoro setup', description: '', tags: [], steps: 1, useCount: 0 }]),
      makeProfile(spy, [{ kind: 'command', text: 'kokoro', count: 2 }])
    )

    const res = await gw.recall('kokoro', { workspace: 'code' as WorkspaceId, stores: ['experience'] })

    expect(res.items.map((i) => i.store)).toEqual(['experience'])
    expect(spy.recipeCalls).toBe(0)
    expect(spy.profileCalls).toEqual([])
  })

  it('returns an empty result for a blank query without touching any store', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [node({ id: 'n1', name: 'kokoro' })]),
      makeEpisodes(spy, []),
      makeRecipes(spy, []),
      makeProfile(spy, [])
    )

    const res = await gw.recall('   ', { workspace: 'code' as WorkspaceId })

    expect(res.items).toEqual([])
    expect(spy.searchCalls).toEqual([])
    expect(spy.recentCalls).toEqual([])
  })
})

describe('KnowledgeGateway.recall — the gateway is not a weaker boundary', () => {
  it('refuses the owner-only recipe + profile stores for an EXTERNAL surface', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [node({ id: 'n1', name: 'kokoro' })]),
      makeEpisodes(spy, []),
      makeRecipes(spy, [{ name: 'kokoro setup', description: 'secret sauce', tags: [], steps: 3, useCount: 7 }]),
      makeProfile(spy, [{ kind: 'command', text: 'npm run deploy', count: 9 }])
    )

    const res = await gw.recall('kokoro', { workspace: 'whatsapp' as WorkspaceId, scope: 'whatsapp#alice' })

    expect(res.items.some((i) => i.store === 'recipe')).toBe(false)
    expect(res.items.some((i) => i.store === 'profile')).toBe(false)
    // Not merely filtered afterwards — never read at all.
    expect(spy.recipeCalls).toBe(0)
    expect(spy.profileCalls).toEqual([])
    // And reported honestly as not-consulted rather than as "nothing there".
    expect(res.unavailableStores).toContain('recipe')
    expect(res.unavailableStores).toContain('profile')
  })

  it('denies owner-private knowledge to an external surface and grants it to the owner', async () => {
    const nodes = [
      node({ id: 'pub', name: 'kokoro public' }),
      node({ id: 'priv', name: 'kokoro private', ownerPrivate: true })
    ]

    const extSpy = new Spy()
    const ext = new KnowledgeGateway(makeKnowledge(extSpy, nodes), null, null, null)
    const extRes = await ext.recall('kokoro', { workspace: 'whatsapp' as WorkspaceId })
    expect(extSpy.searchCalls[0]?.allowPrivate).toBe(false)
    expect(extRes.items.map((i) => i.ref)).toEqual(['pub'])

    const ownSpy = new Spy()
    const own = new KnowledgeGateway(makeKnowledge(ownSpy, nodes), null, null, null)
    const ownRes = await own.recall('kokoro', { workspace: 'code' as WorkspaceId })
    expect(ownSpy.searchCalls[0]?.allowPrivate).toBe(true)
    expect(new Set(ownRes.items.map((i) => i.ref))).toEqual(new Set(['pub', 'priv']))
  })

  it('an UNRESOLVED workspace fails CLOSED (treated as external)', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [node({ id: 'priv', name: 'kokoro', ownerPrivate: true })]),
      makeEpisodes(spy, [episode({ id: 'e1', goal: 'kokoro run' })]),
      makeRecipes(spy, [{ name: 'kokoro setup', description: '', tags: [], steps: 1, useCount: 1 }]),
      makeProfile(spy, [{ kind: 'command', text: 'kokoro', count: 3 }])
    )

    const res = await gw.recall('kokoro', {})

    expect(spy.searchCalls[0]?.allowPrivate).toBe(false)
    expect(res.items).toEqual([])
    expect(spy.recipeCalls).toBe(0)
    // No workspace and not owner ⇒ no episodes may be read either.
    expect(res.items.some((i) => i.store === 'experience')).toBe(false)
  })

  it('narrows an external surface to its OWN thread, never a sibling contact', async () => {
    const spy = new Spy()
    const eps = [
      episode({ id: 'mine', goal: 'kokoro for alice', workspace: 'whatsapp' as WorkspaceId, scope: 'whatsapp#alice' }),
      episode({ id: 'theirs', goal: 'kokoro for bob', workspace: 'whatsapp' as WorkspaceId, scope: 'whatsapp#bob' })
    ]
    const gw = new KnowledgeGateway(null, makeEpisodes(spy, eps), null, null)

    const res = await gw.recall('kokoro', { workspace: 'whatsapp' as WorkspaceId, scope: 'whatsapp#alice' })

    expect(res.items.map((i) => i.ref)).toEqual(['mine'])
    // Scoped read: the workspace was passed down, not left undefined.
    expect(spy.recentCalls).toEqual(['whatsapp'])
  })

  it('lets an OWNER surface recall experience across workspaces', async () => {
    const spy = new Spy()
    const eps = [
      episode({ id: 'a', goal: 'kokoro in code', workspace: 'code' as WorkspaceId, scope: 'code' }),
      episode({ id: 'b', goal: 'kokoro in telegram', workspace: 'telegram' as WorkspaceId, scope: 'telegram' })
    ]
    const gw = new KnowledgeGateway(null, makeEpisodes(spy, eps), null, null)

    const res = await gw.recall('kokoro', { workspace: 'code' as WorkspaceId })

    expect(new Set(res.items.map((i) => i.ref))).toEqual(new Set(['a', 'b']))
    // Cross-workspace read is explicit (undefined = every workspace).
    expect(spy.recentCalls).toEqual([undefined])
  })

  it('tolerates a profile service that predates the structured read', async () => {
    const spy = new Spy()
    const legacy: IProfileService = {
      recordCommand: () => {},
      addCodingStyle: () => {},
      contextFor: () => ''
      // no `entries`
    }
    const gw = new KnowledgeGateway(makeKnowledge(spy, [node({ id: 'n1', name: 'kokoro' })]), null, null, legacy)

    const res = await gw.recall('kokoro', { workspace: 'code' as WorkspaceId })

    expect(res.items.map((i) => i.store)).toEqual(['knowledge'])
    expect(res.emptyStores).toContain('profile')
  })

  it('clamps the limit and orders deterministically', async () => {
    const spy = new Spy()
    const nodes = Array.from({ length: 30 }, (_, i) => node({ id: `n${i}`, name: `kokoro ${i}` }))
    const gw = new KnowledgeGateway(makeKnowledge(spy, nodes), null, null, null)

    const res = await gw.recall('kokoro', { workspace: 'code' as WorkspaceId, limit: 500 })
    const again = await gw.recall('kokoro', { workspace: 'code' as WorkspaceId, limit: 500 })

    expect(res.items.length).toBeLessThanOrEqual(20)
    expect(again.items.map((i) => i.ref)).toEqual(res.items.map((i) => i.ref))
  })
})

/**
 * A knowledge double that implements the SCORED search, so the gateway can rank
 * on real query-relevance. Mirrors the real service's privacy gate.
 */
function makeKnowledgeScored(spy: Spy, hits: KgSearchHit[]): IKnowledgeService {
  return {
    async searchSemantic(_q: string, opts: KnowledgeSearchOptions = {}): Promise<KgNode[]> {
      spy.searchCalls.push(opts)
      return hits.map((h) => h.node).filter((n) => (opts.allowPrivate ? true : !n.ownerPrivate))
    },
    async searchSemanticScored(_q: string, opts: KnowledgeSearchOptions = {}): Promise<KgSearchHit[]> {
      spy.searchCalls.push(opts)
      return hits.filter((h) => (opts.allowPrivate ? true : !h.node.ownerPrivate))
    },
    search: () => [],
    graph: () => ({ graph: { nodes: [], edges: [] }, stats: {} }) as never,
    node: () => null,
    reindex: async () => ({}) as never,
    reindexIfBehind: async () => {},
    contextFor: () => ''
  } as unknown as IKnowledgeService
}

describe('KnowledgeGateway.recall — relevance beats frequency (the "recall ignored my query" fix)', () => {
  it('EXCLUDES a high-frequency profile command that shares no words with the query', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, [node({ id: 'n1', name: 'database schema', summary: 'the users table layout' })]),
      makeEpisodes(spy, []),
      makeRecipes(spy, []),
      // `cd` was used 349× — the single most frequent command — but has NOTHING
      // to do with "database schema". It must not appear at all.
      makeProfile(spy, [{ kind: 'command', text: 'cd', count: 349 }])
    )

    const res = await gw.recall('database schema', { workspace: 'code' as WorkspaceId, limit: 20 })
    const names = res.items.map((i) => i.name)

    expect(names).toContain('database schema')
    expect(names).not.toContain('cd')
    // No profile row survives a query it doesn't match, however frequent.
    expect(res.items.some((i) => i.store === 'profile')).toBe(false)
  })

  it('keeps a frequent command ONLY when it actually matches the query', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledge(spy, []),
      makeEpisodes(spy, []),
      makeRecipes(spy, []),
      makeProfile(spy, [
        { kind: 'command', text: 'npm run build', count: 120 },
        { kind: 'command', text: 'cd', count: 349 }
      ])
    )

    const res = await gw.recall('npm run build', { workspace: 'code' as WorkspaceId })
    const names = res.items.map((i) => i.name)

    expect(names).toContain('npm run build') // shares tokens → relevant, kept
    expect(names).not.toContain('cd') // more frequent, but irrelevant → dropped
  })

  it('ranks a highly-relevant rare node ABOVE a barely-relevant high-frequency one', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledgeScored(spy, [
        // Reinforced on every tool call (944×) but only weakly related to the query.
        { node: node({ id: 'hot', name: 'run_command', type: 'tool', mentionCount: 944 }), relevance: 0.29 },
        // Seen twice, but it IS the query.
        { node: node({ id: 'rel', name: 'kokoro voice setup', type: 'fact', mentionCount: 2 }), relevance: 0.95 }
      ]),
      null,
      null,
      null
    )

    const res = await gw.recall('kokoro voice setup', { workspace: 'assistant' as WorkspaceId })
    const relIdx = res.items.findIndex((i) => i.name === 'kokoro voice setup')
    const hotIdx = res.items.findIndex((i) => i.name === 'run_command')

    // The relevant node wins despite 472× fewer mentions — frequency is a tiebreak,
    // not a ranking. (The frequent node is still present, just below.)
    expect(relIdx).toBe(0)
    expect(hotIdx).toBeGreaterThan(relIdx)
  })

  it('uses the SCORED search when the service provides it (frequency would have inverted the order)', async () => {
    const spy = new Spy()
    const gw = new KnowledgeGateway(
      makeKnowledgeScored(spy, [
        { node: node({ id: 'a', name: 'alpha node', mentionCount: 1000 }), relevance: 0.3 },
        { node: node({ id: 'b', name: 'beta node', mentionCount: 1 }), relevance: 0.9 }
      ]),
      null,
      null,
      null
    )

    const res = await gw.recall('beta', { workspace: 'assistant' as WorkspaceId })

    // If the gateway had ignored relevance and fallen back to frequency, `alpha`
    // (1000×) would lead. Relevance puts `beta` first.
    expect(res.items[0]?.name).toBe('beta node')
  })
})
