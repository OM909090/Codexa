import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeService } from '../main/knowledge/KnowledgeService'
import { KnowledgeExtractor } from '../main/knowledge/KnowledgeExtractor'
import { createKnowledgeTools } from '../main/agent/tools/builtin/KnowledgeTools'
import type {
  IEventBus,
  IIdentityService,
  KgNodeDraft,
  KnowledgePersistence
} from '../main/contracts'
import type { KgEdge, KgNode } from '@shared/ipc'

/**
 * KNOWLEDGE PRIVACY ISOLATION — the containment boundary between the OWNER's
 * knowledge and an EXTERNAL contact surface (`whatsapp`, a different human who
 * can say anything to the agent, including a prompt injection).
 *
 * Three separate holes are pinned here. Each one leaked owner data even though
 * the code LOOKED gated, because the existing gate was `ownerPrivate` and most
 * owner knowledge is not written private:
 *
 *   1. DIRECT-ID READ (`knowledge_neighbors`) bypassed scope gating entirely —
 *      `getNode` is `SELECT * FROM kg_nodes WHERE id = ?`, so `search_knowledge`
 *      being scope-gated in SQL bought nothing once an id was known/guessed.
 *   2. PRIVACY RATCHET — `reinforceNode`'s UPDATE never touched `owner_private`,
 *      so a node created PUBLIC and later re-asserted PRIVATE stayed public
 *      forever (the WhatsApp-contact case: mirrored public with no profile
 *      detail, then enriched with private detail via a natural-key match that
 *      short-circuits to reinforce).
 *   3. OWNER `about` — injected into EVERY workspace's system prompt while the
 *      durable-memories block right below it was carefully gated.
 *
 * The SQLite repository itself cannot run under vitest (better-sqlite3 is built
 * against the Electron ABI — see knowledge-rank.test.ts), so the scope boundary
 * is asserted against the real KnowledgeService over a fake store, and the
 * ratchet is asserted at the extractor→store call boundary, which is where the
 * argument was being dropped.
 */

const bus = { on: () => () => undefined, emit: () => undefined } as unknown as IEventBus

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

function edge(sourceId: string, targetId: string, scope: string): KgEdge {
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
 * Store double for the direct-id path. `getNode`/`edgesForNode`/`neighborNodes`
 * are intentionally NOT scope-aware — exactly like the real SQL, which is the
 * whole point: the boundary has to be enforced by the service above it.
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
    sources: () => [{ id: 's1', nodeId: 'n', kind: 'message', quote: 'owner said something private', createdAt: 0 }],
    search: () => [],
    retrieve: () => [],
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

function build(store: KnowledgePersistence): KnowledgeService {
  const identity = { contextFor: () => '' } as unknown as IIdentityService
  return new KnowledgeService(store, bus, identity, () => '/tmp', () => undefined, null)
}

describe('KnowledgeService.node — scope boundary on the direct-id read', () => {
  // Everything below is NON-private on purpose: `ownerPrivate` was the only gate
  // that existed, and it does not cover the bulk of owner knowledge.
  const nodes = [
    node({ id: 'proj', name: 'codexa', type: 'project', scope: 'code', summary: '/home/owner/secret-project' }),
    node({ id: 'topic', name: 'salary negotiation', type: 'topic', scope: 'code#sess-1' }),
    node({ id: 'g', name: 'owner prefers dark mode', scope: 'global' }),
    node({ id: 'wa', name: 'Bob', type: 'person', scope: 'whatsapp#bob@s.net' }),
    node({ id: 'wa2', name: 'pizza order', type: 'topic', scope: 'whatsapp#bob@s.net' })
  ]
  const edges = [
    edge('wa', 'wa2', 'whatsapp#bob@s.net'), // both endpoints visible to Bob
    edge('wa', 'proj', 'code'), // hop OUT of Bob's scope into the owner's
    edge('wa', 'g', 'global')
  ]

  it('serves any node unrestricted when no caller workspace is given (owner IPC inspector)', () => {
    const svc = build(fakeStore(nodes, edges))
    expect(svc.node('proj')?.node.id).toBe('proj')
    expect(svc.node('topic')?.node.id).toBe('topic')
    expect(svc.node('g')?.node.id).toBe('g')
  })

  it('serves owner-workspace callers unrestricted (assistant/code/telegram)', () => {
    const svc = build(fakeStore(nodes, edges))
    for (const workspace of ['assistant', 'code', 'telegram'] as const) {
      expect(svc.node('topic', { workspace })?.node.id).toBe('topic')
    }
  })

  it('REFUSES an out-of-scope node to an external surface, even by exact id', () => {
    const svc = build(fakeStore(nodes, edges))
    // The core leak: a whatsapp thread naming an owner node's id got the row.
    expect(svc.node('proj', { workspace: 'whatsapp' })).toBeNull()
    expect(svc.node('topic', { workspace: 'whatsapp' })).toBeNull()
  })

  it("REFUSES the 'global' scope to an external surface", () => {
    // 'global' is the owner's cross-workspace store, not a shared public space.
    const svc = build(fakeStore(nodes, edges))
    expect(svc.node('g', { workspace: 'whatsapp' })).toBeNull()
  })

  it('still serves an external surface its OWN conversation scope', () => {
    // Isolation must not become amnesia: Bob's thread still reads Bob's nodes.
    const svc = build(fakeStore(nodes, edges))
    expect(svc.node('wa', { workspace: 'whatsapp' })?.node.id).toBe('wa')
  })

  it('filters neighbors and edges that hop OUT of the visible scope', () => {
    const svc = build(fakeStore(nodes, edges))
    const detail = svc.node('wa', { workspace: 'whatsapp' })
    expect(detail).not.toBeNull()
    // Only the in-scope neighbor survives; `proj` and `g` are not reachable by
    // walking a visible node's relations.
    expect(detail?.neighbors.map((n) => n.id)).toEqual(['wa2'])
    expect(detail?.edges.map((e) => e.scope)).toEqual(['whatsapp#bob@s.net'])
  })

  it('withholds provenance from an external surface', () => {
    // Source rows quote raw message text from whatever conversation produced the
    // node, so they are never exposed off-surface even for a visible node.
    const svc = build(fakeStore(nodes, edges))
    expect(svc.node('wa', { workspace: 'whatsapp' })?.sources).toEqual([])
    // The owner's own inspector still gets them.
    expect(svc.node('wa')?.sources.length).toBe(1)
  })

  it('fails CLOSED when an untrusted caller cannot resolve its workspace', () => {
    // `opts` present but workspace undefined => restrict, do not widen.
    const svc = build(fakeStore(nodes, edges))
    expect(svc.node('wa', {})).toBeNull()
    expect(svc.node('proj', {})).toBeNull()
  })

  it('does not distinguish "no such node" from "not visible"', () => {
    // Both are null, so an external surface cannot probe for the existence of
    // the owner's nodes by id.
    const svc = build(fakeStore(nodes, edges))
    expect(svc.node('proj', { workspace: 'whatsapp' })).toBeNull()
    expect(svc.node('does-not-exist', { workspace: 'whatsapp' })).toBeNull()
  })
})

describe('knowledge_neighbors tool — passes the caller workspace through', () => {
  /** Captures the opts the tool hands the service. */
  function spyService(): { svc: import('../main/contracts').IKnowledgeService; calls: unknown[] } {
    const calls: unknown[] = []
    const svc = {
      graph: () => ({ graph: { nodes: [], edges: [] }, stats: { nodes: 0, edges: 0, byType: {} } }),
      search: () => [],
      searchSemantic: async () => [],
      node: (id: string, opts?: unknown) => {
        calls.push(opts)
        return { node: node({ id, name: 'x' }), edges: [], sources: [], neighbors: [] }
      }
    } as unknown as import('../main/contracts').IKnowledgeService
    return { svc, calls }
  }

  function neighborsTool(svc: import('../main/contracts').IKnowledgeService) {
    const tool = createKnowledgeTools(svc).find((t) => t.name === 'knowledge_neighbors')
    if (!tool) throw new Error('knowledge_neighbors tool missing')
    return tool
  }

  it('forwards __workspace so the service can gate scope', async () => {
    const { svc, calls } = spyService()
    await neighborsTool(svc).run({ id: 'n1', __workspace: 'whatsapp' }, {} as never)
    expect(calls).toEqual([{ workspace: 'whatsapp' }])
  })

  it('falls back to __scope (the shape subagents inject)', async () => {
    const { svc, calls } = spyService()
    await neighborsTool(svc).run({ id: 'n1', __scope: 'code' }, {} as never)
    expect(calls).toEqual([{ workspace: 'code' }])
  })

  it('passes opts (workspace undefined) when unresolvable — service fails closed', async () => {
    const { svc, calls } = spyService()
    await neighborsTool(svc).run({ id: 'n1' }, {} as never)
    // The object is still passed: that is what makes the service restrict rather
    // than serve the whole graph.
    expect(calls).toEqual([{ workspace: undefined }])
  })

  it('rejects an unknown workspace string rather than trusting it', async () => {
    const { svc, calls } = spyService()
    await neighborsTool(svc).run({ id: 'n1', __workspace: 'assistant; DROP' }, {} as never)
    expect(calls).toEqual([{ workspace: undefined }])
  })
})

describe('privacy ratchet — reinforce must not lose owner_private', () => {
  interface Reinforce {
    id: string
    opts?: { ownerPrivate?: boolean; summary?: string }
  }

  /** Store double whose natural-key lookup always matches, forcing the
   *  reinforce path — the branch that dropped privacy. */
  function ratchetStore(match: KgNode): { store: KnowledgePersistence; reinforced: Reinforce[]; inserted: KgNodeDraft[] } {
    const reinforced: Reinforce[] = []
    const inserted: KgNodeDraft[] = []
    const store = {
      findByProp: () => match,
      findByNormName: () => undefined,
      reinforceNode: (id: string, opts?: Reinforce['opts']) => {
        reinforced.push({ id, opts })
      },
      insertNode: (draft: KgNodeDraft) => {
        inserted.push(draft)
        return 'new-id'
      },
      addSource: () => undefined,
      insertEdge: () => '',
      reinforceEdge: () => undefined,
      findEdge: () => undefined,
      getNode: () => undefined
    } as unknown as KnowledgePersistence
    return { store, reinforced, inserted }
  }

  /** Reach the private `resolveNode` through its public contract shape. */
  function resolve(store: KnowledgePersistence, draft: KgNodeDraft): void {
    const extractor = new KnowledgeExtractor({
      store,
      identity: { contextFor: () => '' } as unknown as IIdentityService,
      getProjectRoot: () => '/tmp'
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(extractor as any).resolveNode(draft)
  }

  const publicContact = node({
    id: 'c1',
    name: 'Bob',
    type: 'person',
    scope: 'whatsapp#bob@s.net',
    ownerPrivate: false
  })

  it('forwards ownerPrivate:true on the natural-key reinforce path', () => {
    const { store, reinforced, inserted } = ratchetStore(publicContact)
    // The WhatsApp-contact case: same jid (so it MUST merge, not fork), but now
    // carrying private profile detail.
    resolve(store, {
      type: 'person',
      name: 'Bob',
      scope: 'whatsapp#bob@s.net',
      ownerPrivate: true,
      confidence: 0.9,
      summary: 'brother; lives in Pune',
      naturalKey: { field: 'jid', value: 'bob@s.net' }
    } as KgNodeDraft)
    // It took the merge path (no new node) AND carried the privacy escalation.
    expect(inserted).toEqual([])
    expect(reinforced).toHaveLength(1)
    expect(reinforced[0]?.opts?.ownerPrivate).toBe(true)
  })

  it('forwards ownerPrivate:false so a public re-mirror is a no-op, not a downgrade', () => {
    const { store, reinforced } = ratchetStore({ ...publicContact, ownerPrivate: true })
    resolve(store, {
      type: 'person',
      name: 'Bob',
      scope: 'whatsapp#bob@s.net',
      ownerPrivate: false,
      confidence: 0.5,
      naturalKey: { field: 'jid', value: 'bob@s.net' }
    } as KgNodeDraft)
    // false is the identity value for the store's MAX(owner_private, ?) ratchet:
    // it cannot clear a flag that is already set.
    expect(reinforced[0]?.opts?.ownerPrivate).toBe(false)
  })
})

describe('IdentityService.contextFor — owner "about" is owner-only', () => {
  let home: string
  let prevHome: string | undefined
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let Identity: any

  beforeEach(async () => {
    // Redirect HOME so the service reads/writes a throwaway dir instead of the
    // developer's real ~/.config/codexa. os.homedir() honours $HOME on posix,
    // and paths.ts is deliberately Electron-free, so this is sufficient.
    prevHome = process.env.HOME
    home = mkdtempSync(join(tmpdir(), 'codexa-identity-'))
    process.env.HOME = home
    vi.resetModules()
    Identity = (await import('../main/identity/IdentityService')).IdentityService
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  })

  function svcWithOwner(): { contextFor: (scope: string, ws: string) => string } {
    const svc = new Identity()
    svc.setOwner({ name: 'Om', callMe: 'Om', about: 'CTO at Acme; treating hypertension; salary 42L' })
    return svc
  }

  it.runIf(process.platform !== 'win32')('injects about on owner surfaces', () => {
    const svc = svcWithOwner()
    for (const ws of ['assistant', 'code', 'telegram']) {
      expect(svc.contextFor(`${ws}#1`, ws)).toContain('hypertension')
    }
  })

  it.runIf(process.platform !== 'win32')('withholds about from the external whatsapp surface', () => {
    const svc = svcWithOwner()
    const out = svc.contextFor('whatsapp#bob@s.net', 'whatsapp')
    expect(out).not.toContain('hypertension')
    expect(out).not.toContain('42L')
    expect(out).not.toContain('- About:')
  })

  it.runIf(process.platform !== 'win32')('still names the owner on whatsapp so the agent can say who it works for', () => {
    const svc = svcWithOwner()
    const out = svc.contextFor('whatsapp#bob@s.net', 'whatsapp')
    expect(out).toContain('Om')
  })

  it.runIf(process.platform !== 'win32')('omits the owner block entirely when only `about` is set and the surface is external', () => {
    const svc = new Identity()
    svc.setOwner({ about: 'private notes only' })
    const out = svc.contextFor('whatsapp#bob@s.net', 'whatsapp')
    expect(out).not.toContain('Your owner')
    expect(out).not.toContain('private notes only')
  })
})
