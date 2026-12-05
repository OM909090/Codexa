/**
 * WHATSAPP ITEM 1 — per-user/per-group memory, separate but Codexa-grade.
 *
 * Pins the fixes from the Item 1 batch (NOT RUN — no node_modules in this
 * extracted copy, so these are source/behavioural guards for the owner's
 * side to run with `npm test`):
 *
 *   (a) search_knowledge passes the per-conversation scope (`whatsapp#<jid>`)
 *       to searchSemantic, so a thread sees its own per-JID nodes; the
 *       service honours that scope (and fails closed to the bare workspace
 *       scope when no conversation scope is passed). The gateway's knowledge
 *       leg translates the logical scope MemoryTools.resolveScope produces
 *       (`KG_WHATSAPP_PERSON/<jid>`) into the SQL scope the KG service keys
 *       nodes by.
 *   (b) knowledge_neighbors / KnowledgeService.node requires the EXACT
 *       conversation scope for external callers — a thread scoped to Bob can
 *       no longer walk a known id into Alice's nodes or the owner's graph.
 *   (c) capturePass never stages a contact NAME from fact text, and the
 *       per-turn "learned …" staged summary collapses to ONE row per scope.
 *   (e) update_notes can never land in `whatsapp:unattributed` when a
 *       conversation id exists.
 *   (f) remember_fact defaults confidence to 0.8 (1.0 only with provenance).
 *   (g) KnowledgeService.render() carries evidence fragments (conf/stale/×N).
 *   (h) contextFor on the external WhatsApp surface splits query-relevant
 *       hits from salient background; owner surfaces keep the single list.
 */
import { describe, it, expect, vi } from 'vitest'
import { createKnowledgeTools } from '../main/agent/tools/builtin/KnowledgeTools'
import { createMemoryTools } from '../main/agent/tools/builtin/MemoryTools'
import { captureFromTurn, type CaptureInput } from '../main/services/whatsapp/capturePass'
import { KnowledgeService } from '../main/knowledge/KnowledgeService'
import type {
  IEventBus,
  IIdentityService,
  IKnowledgeService,
  IWorkingMemoryService,
  KnowledgePersistence
} from '../main/contracts'
import type { IMemoryBookService } from '../main/knowledge/MemoryBookService'
import type { KgEdge, KgNode } from '@shared/ipc'

const bus = { on: () => () => undefined, emit: () => undefined } as unknown as IEventBus
const signal = () => new AbortController().signal

function kgNode(over: Partial<KgNode> & Pick<KgNode, 'id' | 'name'>): KgNode {
  return {
    type: 'fact',
    summary: '',
    scope: 'global',
    ownerPrivate: false,
    confidence: 1,
    mentionCount: 1,
    createdAt: 0,
    updatedAt: 0,
    props: {},
    ...over
  }
}

function kgEdge(sourceId: string, targetId: string, scope: string): KgEdge {
  return {
    id: `e:${sourceId}->${targetId}`,
    sourceId,
    targetId,
    rel: 'RELATED_TO',
    scope,
    ownerPrivate: false,
    confidence: 1,
    weight: 1
  }
}

/**
 * Store double whose lexical + pool reads honour the `scopes` filter exactly
 * like the real SQL scope clause — the point of the double is that the scope
 * the service is handed is the scope that decides visibility.
 */
function fakeStore(nodes: KgNode[], edges: KgEdge[] = []): KnowledgePersistence {
  return {
    getNode: (id: string) => nodes.find((n) => n.id === id),
    edgesForNode: (id: string) => edges.filter((e) => e.sourceId === id || e.targetId === id),
    neighborNodes: (id: string) => {
      const ids = new Set(
        edges.filter((e) => e.sourceId === id || e.targetId === id).map((e) => (e.sourceId === id ? e.targetId : e.sourceId))
      )
      return nodes.filter((n) => ids.has(n.id))
    },
    sources: () => [],
    search: (_q: string, filter: any) => {
      const scopes: string[] | undefined = filter?.scopes
      return nodes.filter((n) => !scopes || scopes.includes(n.scope))
    },
    retrieve: (scopes: string[]) => nodes.filter((n) => scopes.includes(n.scope)),
    graph: () => ({ nodes: [], edges: [] }),
    neighborhood: () => ({ nodes: [], edges: [] }),
    stats: () => ({ nodes: 0, edges: 0, byType: {} }),
    insertNode: () => '',
    reinforceNode: () => undefined,
    invalidateNode: () => undefined,
    findByProp: () => undefined,
    findByNormName: () => undefined,
    insertEdge: () => '',
    reinforceEdge: () => undefined,
    findEdge: () => undefined,
    addSource: () => undefined,
    personNodes: () => [],
    recentTaskNodes: () => [],
    getExtractState: () => ({}) as never,
    setExtractState: () => undefined,
    listSessions: () => [],
    messagesForSessionAfter: () => [],
    listSourceContacts: () => []
  } as unknown as KnowledgePersistence
}

function buildService(store: KnowledgePersistence): KnowledgeService {
  const identity = { contextFor: () => '' } as unknown as IIdentityService
  return new KnowledgeService(store, bus, identity, () => '/tmp', () => undefined, null)
}

describe('(a) search_knowledge passes the per-conversation scope', () => {
  function fakeKnowledge(nodes: KgNode[]) {
    const seenOpts: Array<Record<string, unknown> | undefined> = []
    const service = {
      searchSemantic: async (_q: string, opts?: any) => {
        seenOpts.push(opts)
        return nodes.filter((n) => !opts?.scope || n.scope === opts.scope || n.scope === opts?.workspace)
      },
      node: () => null
    } as unknown as IKnowledgeService
    return { service, seenOpts }
  }

  const bobNode = kgNode({ id: 'n-bob', name: 'Bob likes hiking', scope: 'whatsapp#bob@s.net' })

  it('passes whatsapp#<jid> for a DM conversation', async () => {
    const { service, seenOpts } = fakeKnowledge([bobNode])
    const tool = createKnowledgeTools(service).find((t) => t.name === 'search_knowledge')!
    const res = await tool.run({ __workspace: 'whatsapp', __conversationId: 'bob@s.net', query: 'hiking' }, signal())
    expect(res.isError).toBeFalsy()
    expect(seenOpts[0]?.scope).toBe('whatsapp#bob@s.net')
    expect(seenOpts[0]?.workspace).toBe('whatsapp')
    expect(res.text).toContain('Bob likes hiking')
  })

  it('passes whatsapp#<gid> for a group conversation', async () => {
    const { service, seenOpts } = fakeKnowledge([kgNode({ id: 'n-g', name: 'Group hike plan', scope: 'whatsapp#room@g.us' })])
    const tool = createKnowledgeTools(service).find((t) => t.name === 'search_knowledge')!
    await tool.run({ __workspace: 'whatsapp', __conversationId: 'room@g.us', query: 'hike' }, signal())
    expect(seenOpts[0]?.scope).toBe('whatsapp#room@g.us')
  })

  it('passes no conversation scope for owner workspaces', async () => {
    const { service, seenOpts } = fakeKnowledge([bobNode])
    const tool = createKnowledgeTools(service).find((t) => t.name === 'search_knowledge')!
    await tool.run({ __workspace: 'assistant', query: 'hiking' }, signal())
    expect(seenOpts[0]?.scope).toBeUndefined()
  })

  it('service: a scoped search returns the thread’s own nodes, not a sibling’s', async () => {
    const nodes = [
      kgNode({ id: 'n-bob', name: 'Bob likes hiking', scope: 'whatsapp#bob@s.net' }),
      kgNode({ id: 'n-alice', name: 'Alice likes hiking', scope: 'whatsapp#alice@s.net' }),
      kgNode({ id: 'n-bare', name: 'Generic hiking note', scope: 'whatsapp' })
    ]
    const svc = buildService(fakeStore(nodes))
    const hits = await svc.searchSemantic('hiking', { workspace: 'whatsapp', scope: 'whatsapp#bob@s.net' })
    expect(hits.map((n) => n.id).sort()).toEqual(['n-bare', 'n-bob'])
  })

  it('service: without a conversation scope only the bare workspace scope is visible', async () => {
    const nodes = [
      kgNode({ id: 'n-bob', name: 'Bob likes hiking', scope: 'whatsapp#bob@s.net' }),
      kgNode({ id: 'n-bare', name: 'Generic hiking note', scope: 'whatsapp' })
    ]
    const svc = buildService(fakeStore(nodes))
    const hits = await svc.searchSemantic('hiking', { workspace: 'whatsapp' })
    expect(hits.map((n) => n.id)).toEqual(['n-bare'])
  })
})

describe('(b) knowledge_neighbors requires the exact conversation scope', () => {
  const nodes = [
    kgNode({ id: 'bob', name: 'Bob', type: 'person', scope: 'whatsapp#bob@s.net' }),
    kgNode({ id: 'bob2', name: 'Bob weekend plan', type: 'fact', scope: 'whatsapp#bob@s.net' }),
    kgNode({ id: 'alice', name: 'Alice', type: 'person', scope: 'whatsapp#alice@s.net' }),
    kgNode({ id: 'proj', name: 'codexa', type: 'project', scope: 'code', summary: '/home/owner/secret-project' })
  ]
  const edges = [
    kgEdge('bob', 'bob2', 'whatsapp#bob@s.net'),
    kgEdge('bob', 'alice', 'whatsapp#alice@s.net'),
    kgEdge('bob', 'proj', 'code')
  ]

  it('serves the thread’s own node when the exact scope is threaded', () => {
    const svc = buildService(fakeStore(nodes, edges))
    expect(svc.node('bob', { workspace: 'whatsapp', scope: 'whatsapp#bob@s.net' })?.node.id).toBe('bob')
  })

  it('REFUSES a sibling contact’s node to a scoped thread, even by exact id', () => {
    const svc = buildService(fakeStore(nodes, edges))
    expect(svc.node('alice', { workspace: 'whatsapp', scope: 'whatsapp#bob@s.net' })).toBeNull()
  })

  it('REFUSES owner nodes to a scoped thread', () => {
    const svc = buildService(fakeStore(nodes, edges))
    expect(svc.node('proj', { workspace: 'whatsapp', scope: 'whatsapp#bob@s.net' })).toBeNull()
  })

  it('filters neighbors/edges to the exact permitted set (no hop into another scope)', () => {
    const svc = buildService(fakeStore(nodes, edges))
    const detail = svc.node('bob', { workspace: 'whatsapp', scope: 'whatsapp#bob@s.net' })
    expect(detail?.neighbors.map((n) => n.id)).toEqual(['bob2'])
    expect(detail?.edges.map((e) => e.scope)).toEqual(['whatsapp#bob@s.net'])
  })

  it('tool: knowledge_neighbors threads the conversation scope to node()', async () => {
    const seenOpts: Array<Record<string, unknown> | undefined> = []
    const service = {
      searchSemantic: async () => [],
      node: (id: string, opts?: any) => {
        seenOpts.push(opts)
        return id === 'bob' && opts?.scope === 'whatsapp#bob@s.net'
          ? { node: nodes[0], edges: [], sources: [], neighbors: [] }
          : null
      }
    } as unknown as IKnowledgeService
    const tool = createKnowledgeTools(service).find((t) => t.name === 'knowledge_neighbors')!
    const res = await tool.run({ __workspace: 'whatsapp', __conversationId: 'bob@s.net', nodeId: 'bob' }, signal())
    expect(seenOpts[0]?.scope).toBe('whatsapp#bob@s.net')
    expect(res.text).toContain('Bob')
    // Same node id from Alice's thread: the gate refuses it.
    const denied = await tool.run({ __workspace: 'whatsapp', __conversationId: 'alice@s.net', nodeId: 'bob' }, signal())
    expect(denied.text).toContain('not found or not accessible')
  })
})

describe('(c) capturePass never stages a name from fact text; one summary row per scope', () => {
  function makeProvider(raw: unknown) {
    return {
      stream: vi.fn(async function* () {
        yield { type: 'text', text: typeof raw === 'string' ? raw : JSON.stringify(raw) }
        yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 40, costUsd: 0 } }
      })
    } as never
  }

  /** Identity double with real staged-write semantics (dedupe + list + reject). */
  function makeIdentity() {
    const written: Array<{ id: string; text: string; label?: string; scope?: string }> = []
    const staged = new Map<string, Array<{ id: string; patch: Record<string, unknown>; provenance: string; stagedAt: number }>>()
    let seq = 0
    return {
      written,
      staged,
      addMemory(text: string, opts?: { label?: string; scope?: string }) {
        const item = { id: `n-${written.length}`, text, label: opts?.label, scope: opts?.scope }
        written.push(item)
        return item as never
      },
      listMemories(scope?: string) {
        return written
          .filter((m) => (scope ? m.scope === scope : true))
          .map((m) => ({ id: m.id, text: m.text, label: m.label, scope: m.scope, createdAt: 1 })) as never
      },
      stageProfileWrite(scope: string, patch: Record<string, unknown>, provenance: string) {
        const list = staged.get(scope) ?? []
        const sig = JSON.stringify({ p: patch, r: provenance })
        const existing = list.find((e) => JSON.stringify({ p: e.patch, r: e.provenance }) === sig)
        if (existing) return existing.id
        const id = `staged-${++seq}`
        list.push({ id, patch: { scope, ...patch }, provenance, stagedAt: Date.now() })
        staged.set(scope, list)
        return id
      },
      listStagedWrites(scope: string) {
        return [...(staged.get(scope) ?? [])]
      },
      rejectStagedWrite(scope: string, id: string) {
        const list = staged.get(scope) ?? []
        const next = list.filter((e) => e.id !== id)
        if (next.length === list.length) return false
        staged.set(scope, next)
        return true
      }
    } as never
  }

  const TURN1_USER = 'Hi there, my name is Alice and I like hiking in the hills'
  const TURN1_AGENT = 'Nice to meet you Alice, tell me more about hiking.'
  const TURN2_USER = 'I also really prefer morning hikes to evening walks with friends'
  const TURN2_AGENT = 'Morning hikes it is.'

  async function runTurn(identity: ReturnType<typeof makeIdentity>, userLine: string, agentReply: string, facts: unknown[], waId: string) {
    const input: CaptureInput = {
      jid: 'bob@s.net',
      userLine,
      agentReply,
      provider: makeProvider({ facts }),
      identity,
      waId,
      existingProfile: undefined
    }
    return captureFromTurn(input)
  }

  it('never stages `name` from fact text, even when the fact IS a name', async () => {
    const identity = makeIdentity()
    const res = await runTurn(
      identity,
      TURN1_USER,
      TURN1_AGENT,
      [{ text: 'Her name is Alice', evidence: 'my name is Alice', confidence: 0.9, kind: 'person' }],
      'w1'
    )
    expect(res.wrote).toBe(1)
    const rows = [...(((identity as any).staged.get('whatsapp#bob@s.net') ?? []) as Array<{ patch: Record<string, unknown>; provenance: string }>)]
    expect(rows.length).toBe(1)
    expect(rows[0]?.patch).not.toHaveProperty('name')
    expect(rows[0]?.patch.notes).toBe('learned person')
    expect(rows[0]?.provenance).toBe('agent:capture:learned')
  })

  it('collapses the "learned …" summary to one row per scope across turns', async () => {
    const identity = makeIdentity()
    // A row staged by another path must survive the collapse untouched.
    ;(identity as any).stageProfileWrite('whatsapp#bob@s.net', { notes: 'learned something' }, 'agent:remember_contact')
    await runTurn(
      identity,
      TURN1_USER,
      TURN1_AGENT,
      [{ text: 'Her name is Alice', evidence: 'my name is Alice', confidence: 0.9, kind: 'person' }],
      'w1'
    )
    await runTurn(
      identity,
      TURN2_USER,
      TURN2_AGENT,
      [{ text: 'Prefers morning hikes', evidence: 'prefer morning hikes', confidence: 0.9, kind: 'preference' }],
      'w2'
    )
    const rows = [...(((identity as any).staged.get('whatsapp#bob@s.net') ?? []) as Array<{ id: string; patch: Record<string, unknown>; provenance: string }>)]
    const summaries = rows.filter((r) => typeof (r.patch as any).notes === 'string' && ((r.patch as any).notes as string).startsWith('learned '))
    // The remember_contact row + exactly one capture summary (the latest).
    expect(rows.length).toBe(2)
    expect(summaries.map((r) => (r.patch as any).notes)).toEqual(['learned something', 'learned preference'])
  })
})

describe('(e) update_notes never lands in whatsapp:unattributed with a conversation id', () => {
  function makeWorkingMemory() {
    const calls: Array<{ method: string; scope: string; text?: string }> = []
    const notes = new Map<string, string>()
    const wm = {
      calls,
      appendNote(scope: string, text: string) {
        calls.push({ method: 'appendNote', scope, text })
        const next = notes.get(scope) ? `${notes.get(scope)}\n${text}` : text
        notes.set(scope, next)
        return next.length
      },
      setNotes(scope: string, text: string) {
        calls.push({ method: 'setNotes', scope, text })
        notes.set(scope, text)
        return text.length
      },
      clearNotes(scope: string) {
        calls.push({ method: 'clearNotes', scope })
        notes.delete(scope)
      },
      notesFor(scope: string) {
        return notes.get(scope) ?? ''
      }
    }
    return wm as unknown as IWorkingMemoryService & { calls: typeof calls }
  }

  it('resolves to whatsapp#<jid> from __conversationId even when __scope is bare whatsapp', async () => {
    const wm = makeWorkingMemory()
    const tool = createMemoryTools({ workingMemory: wm }).find((t) => t.name === 'update_notes')!
    const res = await tool.run({ __workspace: 'whatsapp', __scope: 'whatsapp', __conversationId: 'bob@s.net', notes: 'decided Friday', mode: 'append' }, signal())
    expect(res.isError).toBeFalsy()
    expect(wm.calls[0]?.scope).toBe('whatsapp#bob@s.net')
    expect(res.text).toContain('[whatsapp#bob@s.net]')
  })

  it('still uses the isolated unattributed bucket when no conversation id exists', async () => {
    const wm = makeWorkingMemory()
    const tool = createMemoryTools({ workingMemory: wm }).find((t) => t.name === 'update_notes')!
    await tool.run({ __workspace: 'whatsapp', __scope: 'whatsapp', notes: 'decided Friday', mode: 'append' }, signal())
    expect(wm.calls[0]?.scope).toBe('whatsapp:unattributed')
  })

  it('leaves owner surfaces on their existing derivation', async () => {
    const wm = makeWorkingMemory()
    const tool = createMemoryTools({ workingMemory: wm }).find((t) => t.name === 'update_notes')!
    await tool.run({ __workspace: 'assistant', notes: 'decided Friday', mode: 'append' }, signal())
    expect(wm.calls[0]?.scope).toBe('assistant')
  })
})

describe('(f) remember_fact defaults confidence to 0.8', () => {
  function makeMemoryBook() {
    const added: Array<Record<string, unknown>> = []
    const book = {
      added,
      findBook: () => undefined,
      ensureBook: (_scope: string, title: string) => ({ id: 'b1', title }),
      ensureChapter: (_bookId: string, title: string) => ({ id: 'c1', title }),
      addEntry: (e: Record<string, unknown>) => {
        added.push(e)
        return { id: `e${added.length}`, ...e }
      }
    }
    return book as unknown as IMemoryBookService & { added: typeof added }
  }

  async function remember(book: ReturnType<typeof makeMemoryBook>, input: Record<string, unknown>) {
    const tool = createMemoryTools({ memoryBook: book }).find((t) => t.name === 'remember_fact')!
    return tool.run({ __workspace: 'whatsapp', __conversationId: 'bob@s.net', book: 'Bob', chapter: 'General', ...input }, signal())
  }

  it('defaults to 0.8 with no confidence and no provenance', async () => {
    const book = makeMemoryBook()
    const res = await remember(book, { title: 'Bob likes hiking' })
    expect(res.isError).toBeFalsy()
    expect(book.added[0]?.confidence).toBe(0.8)
  })

  it('defaults to 1.0 when provenance is supplied', async () => {
    const book = makeMemoryBook()
    await remember(book, { title: 'Bob likes hiking', provenance: 'user said so this turn' })
    expect(book.added[0]?.confidence).toBe(1)
  })

  it('an explicit confidence always wins', async () => {
    const book = makeMemoryBook()
    await remember(book, { title: 'Bob likes hiking', confidence: 0.6, provenance: 'user said so' })
    expect(book.added[0]?.confidence).toBe(0.6)
  })
})

describe('(g)+(h) contextFor evidence fragments and Relevant/background split', () => {
  const relevant = kgNode({
    id: 'r1',
    type: 'fact',
    name: 'Alice likes hiking',
    summary: 'loves mountain trails and early starts',
    scope: 'whatsapp#bob@s.net',
    confidence: 0.6,
    mentionCount: 3,
    updatedAt: Date.now() - 20 * 86_400_000
  })
  const background = kgNode({
    id: 'b1',
    type: 'fact',
    name: 'Bob collects stamps',
    summary: 'philately since childhood',
    scope: 'whatsapp#bob@s.net',
    confidence: 1,
    mentionCount: 50,
    updatedAt: Date.now()
  })

  it('renders evidence fragments and splits relevant from background on whatsapp', () => {
    const svc = buildService(fakeStore([relevant, background]))
    const out = svc.contextFor('whatsapp#bob@s.net', 'whatsapp', 'hiking')
    expect(out).toContain('conf 0.60')
    expect(out).toContain('×3')
    expect(out).toContain('Relevant to this turn:')
    expect(out).toContain('Salient background (not query-matched):')
    expect(out.indexOf('Alice likes hiking')).toBeLessThan(out.indexOf('Salient background'))
    expect(out.indexOf('Bob collects stamps')).toBeGreaterThan(out.indexOf('Salient background'))
  })

  it('owner surfaces keep the single list (no split) but still get evidence', () => {
    // Owner-scoped nodes: the owner's contextFor scopes are the owner
    // workspaces (no whatsapp# prefix), so the fixture nodes live there.
    const ownerRelevant = kgNode({
      id: 'r2',
      type: 'fact',
      name: 'Owner likes hiking',
      summary: 'mountain trails',
      scope: 'assistant',
      confidence: 0.6,
      mentionCount: 3,
      updatedAt: Date.now() - 20 * 86_400_000
    })
    const ownerBackground = kgNode({
      id: 'b2',
      type: 'fact',
      name: 'Owner collects stamps',
      summary: 'philately',
      scope: 'assistant',
      confidence: 1,
      mentionCount: 50,
      updatedAt: Date.now()
    })
    const svc = buildService(fakeStore([ownerRelevant, ownerBackground]))
    const out = svc.contextFor('assistant#sess-1', 'assistant', 'hiking')
    expect(out).not.toContain('Salient background')
    expect(out).not.toContain('Relevant to this turn:')
    expect(out).toContain('conf 0.60')
  })

  it('no query means no split (everything stays one list)', () => {
    const svc = buildService(fakeStore([relevant, background]))
    const out = svc.contextFor('whatsapp#bob@s.net', 'whatsapp', '')
    expect(out).not.toContain('Salient background')
  })
})
