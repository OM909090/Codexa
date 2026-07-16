import { describe, it, expect } from 'vitest'
import { createKnowledgeTools } from '../main/agent/tools/builtin/KnowledgeTools'
import type { IKnowledgeService } from '../main/contracts'
import type { Tool } from '../main/agent/types'
import type { KgNode, KgNodeDetail, KgFilter } from '@shared/ipc'

/** Minimal KgNode factory — only the fields the tools read. */
function node(over: Partial<KgNode> & Pick<KgNode, 'id' | 'name'>): KgNode {
  return {
    type: 'fact',
    summary: '',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: 0,
    updatedAt: 0,
    ...over
  }
}

/**
 * Fake service backed by a fixed node list. `search` honours the
 * includePrivate flag exactly like the SQL store (private nodes only surface
 * when includePrivate is true); the tool then re-filters defensively.
 */
function fakeKnowledge(nodes: KgNode[]): IKnowledgeService {
  return {
    graph: () => ({ graph: { nodes: [], edges: [] }, stats: { nodes: 0, edges: 0, byType: {} } }),
    node: (id: string): KgNodeDetail | null => {
      const n = nodes.find((x) => x.id === id)
      if (!n) return null
      return { node: n, edges: [], sources: [], neighbors: nodes.filter((x) => x.id !== id) }
    },
    search: (query: string, filter?: KgFilter): KgNode[] => {
      const q = query.toLowerCase()
      return nodes
        .filter((n) => (filter?.includePrivate ? true : !n.ownerPrivate))
        .filter((n) => `${n.name} ${n.summary ?? ''}`.toLowerCase().includes(q))
    },
    reindex: async () => ({ nodes: 0, edges: 0, byType: {} }),
    reindexIfBehind: async () => {},
    contextFor: () => ''
  } as IKnowledgeService
}

const NODES: KgNode[] = [
  node({ id: 'p1', type: 'person', name: 'Alice', summary: 'the project lead' }),
  node({ id: 'pr1', type: 'project', name: 'Apollo', summary: 'the billing rewrite' }),
  node({ id: 'sec1', type: 'fact', name: 'Apollo api key', summary: 'secret', props: { sensitive: true } }),
  node({ id: 'priv1', type: 'fact', name: 'Apollo owner note', summary: 'private detail', ownerPrivate: true })
]

describe('knowledge tools', () => {
  const tools = createKnowledgeTools(fakeKnowledge(NODES))
  const searchKnowledge = tools[0] as Tool
  const knowledgeNeighbors = tools[1] as Tool
  // Tool.run requires an AbortSignal; a never-aborted one is fine for tests.
  const run = (t: Tool, input: Record<string, unknown>) => t.run(input, new AbortController().signal)

  it('exposes both tools to every workspace', () => {
    expect(searchKnowledge.name).toBe('search_knowledge')
    expect(knowledgeNeighbors.name).toBe('knowledge_neighbors')
    expect(searchKnowledge.workspaces).toBe('all')
    expect(knowledgeNeighbors.workspaces).toBe('all')
    expect(searchKnowledge.destructive).toBe(false)
  })

  it('search returns matching public nodes with ids', async () => {
    const r = await run(searchKnowledge, { query: 'Apollo', __workspace: 'assistant' })
    expect(r.isError).toBeFalsy()
    expect(r.text).toContain('Apollo')
    expect(r.text).toContain('(id: pr1)')
  })

  it('search excludes secret-flagged nodes even for owner workspaces', async () => {
    const r = await run(searchKnowledge, { query: 'Apollo', __workspace: 'assistant' })
    expect(r.text).not.toContain('api key')
  })

  it('owner-private nodes surface for assistant/code but NOT whatsapp/telegram', async () => {
    const owner = await run(searchKnowledge, { query: 'Apollo', __workspace: 'code' })
    expect(owner.text).toContain('owner note')
    const contact = await run(searchKnowledge, { query: 'Apollo', __workspace: 'whatsapp' })
    expect(contact.text).not.toContain('owner note')
  })

  it('search errors on empty query', async () => {
    const r = await run(searchKnowledge, { query: '   ', __workspace: 'assistant' })
    expect(r.isError).toBe(true)
  })

  it('search reports a clean miss when nothing matches', async () => {
    const r = await run(searchKnowledge, { query: 'zzz-nope', __workspace: 'assistant' })
    expect(r.isError).toBeFalsy()
    expect(r.text.toLowerCase()).toContain('no knowledge')
  })

  it('neighbors expands a node and lists related ids', async () => {
    const r = await run(knowledgeNeighbors, { id: 'p1', __workspace: 'assistant' })
    expect(r.isError).toBeFalsy()
    expect(r.text).toContain('Alice')
    expect(r.text).toContain('(id: pr1)')
  })

  it('neighbors hides an owner-private node from a contact thread even by id', async () => {
    const r = await run(knowledgeNeighbors, { id: 'priv1', __workspace: 'whatsapp' })
    expect(r.isError).toBe(true)
  })

  it('neighbors errors on unknown id', async () => {
    const r = await run(knowledgeNeighbors, { id: 'does-not-exist', __workspace: 'assistant' })
    expect(r.isError).toBe(true)
  })
})
