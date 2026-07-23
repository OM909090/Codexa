import type { IKnowledgeService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { KgNode } from '@shared/ipc'

/**
 * Agent-callable knowledge-graph query tools. The graph is otherwise
 * PUSH-only: `KnowledgeService.contextFor` pins a lexically-ranked slice into
 * the system prompt every turn (bounded to ~800 tokens / 24 nodes). That covers
 * the "always-relevant" facts, but the agent has no way to PULL a specific fact
 * it needs mid-task that didn't make the cut. These tools close that gap:
 * `search_knowledge` finds nodes by query; `knowledge_neighbors` expands one
 * node's immediate relations so the agent can follow a fact to its context.
 *
 * PRIVACY: the same rule the injected block enforces (KnowledgeService.ts) is
 * applied here — the owner surfaces (assistant/code/telegram) may see owner-
 * private nodes; the external whatsapp surface (a different person) never does.
 * Secret-flagged nodes are always excluded. The conversation scope/workspace is
 * injected by the orchestrator as `__workspace`/`__scope`, so the model never
 * has to reason about it.
 */

/** Nodes the extractor flagged as holding a secret must never surface. */
function isSensitive(n: KgNode): boolean {
  return n.props?.sensitive === true
}

/** Owner surfaces may read owner-private knowledge; the whatsapp contact
 *  surface cannot. */
function allowsPrivate(input: Record<string, unknown>): boolean {
  // Prefer the explicit workspace the orchestrator injects; fall back to the
  // scope (subagents inject `__scope: <workspace>`). assistant/code/telegram are
  // all the owner; only whatsapp (a different person) stays gated.
  const ws = String(input.__workspace ?? input.__scope ?? '')
  return ws === 'assistant' || ws === 'code' || ws === 'telegram'
}

/** Compact one node to a prompt-friendly cell: `[type] name — summary`. No
 *  leading bullet — callers add their own `-` / arrow prefix. */
function renderNode(n: KgNode): string {
  const summary = (n.summary ?? '').trim().replace(/\s+/g, ' ')
  const clipped = summary.length > 200 ? `${summary.slice(0, 197)}…` : summary
  return `[${n.type}] ${n.name}${clipped ? ` — ${clipped}` : ''}`
}

/** Turn a relation token into a readable phrase for the model: `WORKS_ON` →
 *  "works on". Falls back to the raw token if it isn't the usual SNAKE_CASE. */
function humanizeRel(rel: string): string {
  const r = (rel ?? '').trim()
  return r ? r.toLowerCase().replace(/_/g, ' ') : 'related to'
}

/** Max relationship lines rendered for one node (a hub node can have many). */
const MAX_NEIGHBOR_ROWS = 40

export function createKnowledgeTools(knowledge: IKnowledgeService): Tool[] {
  const searchKnowledge: Tool = {
    name: 'search_knowledge',
    description:
      'Look up a fact from your long-term KNOWLEDGE GRAPH — the durable, cross-session memory built from every ' +
      'past conversation, task, contact, and project (people, preferences, projects, decisions, files, tools). ' +
      'WHEN: mid-task you need a specific detail that is NOT already in your context — who someone is, a past ' +
      'decision, a project fact, how the owner likes something done. This is RECALL of established knowledge, ' +
      'distinct from remember_* (which WRITES new facts). Narrow with `type` when you know the kind you want. ' +
      'RETURNS: the top matching nodes as "[type] name — summary (id: …)" lines; call knowledge_neighbors(id) ' +
      'on any hit to see HOW it connects.',
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are trying to recall (names, topics, keywords).' },
        type: {
          type: 'string',
          description:
            'Optional filter to ONE kind of node for a precise result: person | project | decision | fact | ' +
            'topic | organization | file | tool | url | event. Omit to search every kind.'
        },
        limit: { type: 'number', description: 'Max results to return (default 8, max 20).' }
      },
      required: ['query']
    },
    async run(input): Promise<ToolResult> {
      const query = String(input.query ?? '').trim()
      if (!query) return { text: 'Provide a query describing what to recall.', isError: true }
      const allowPrivate = allowsPrivate(input)
      const limit = Math.max(1, Math.min(20, Number(input.limit) || 8))
      const type = typeof input.type === 'string' && input.type.trim() ? input.type.trim().toLowerCase() : undefined
      // Over-fetch a little so post-filtering (privacy + secrets) still fills
      // the requested limit, then apply the same gate the injected block uses.
      const hits = knowledge
        .search(query, { includePrivate: allowPrivate, limit: limit * 3, ...(type ? { types: [type] } : {}) })
        .filter((n) => (allowPrivate || !n.ownerPrivate) && !isSensitive(n))
        .slice(0, limit)
      if (hits.length === 0) {
        const ofType = type ? ` of type "${type}"` : ''
        return { text: `No knowledge${ofType} found for "${query}". It may not have been learned yet${type ? ' — try again without the type filter' : ''}.` }
      }
      const lines = hits.map((n) => `- ${renderNode(n)}  (id: ${n.id})`)
      return {
        text:
          `Knowledge matches for "${query}"${type ? ` (type: ${type})` : ''}:\n${lines.join('\n')}\n\n` +
          'Call knowledge_neighbors(id) on any result to see its relationships.'
      }
    }
  }

  const knowledgeNeighbors: Tool = {
    name: 'knowledge_neighbors',
    description:
      'Expand ONE knowledge-graph node into its immediate RELATIONS — how it connects to the people, projects, ' +
      'files, decisions, and facts around it, with each relationship NAMED and DIRECTED. WHEN: search_knowledge ' +
      'returned an id and you want the surrounding context (e.g. what a person works on, which decisions touch a ' +
      'file). RETURNS: the node, then one line per connection as "→ works on · [type] name (id: …)" where → is a ' +
      'relation FROM this node and ← is a relation INTO it, strongest relationships first.',
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The node id from a prior search_knowledge result.' }
      },
      required: ['id']
    },
    async run(input): Promise<ToolResult> {
      const id = String(input.id ?? '').trim()
      if (!id) return { text: 'Provide the node id to expand (from search_knowledge).', isError: true }
      const allowPrivate = allowsPrivate(input)
      const detail = knowledge.node(id)
      if (!detail) return { text: `No knowledge node with id "${id}".`, isError: true }
      // Gate the node itself: a contact thread must not read an owner-private
      // node even by direct id.
      if ((!allowPrivate && detail.node.ownerPrivate) || isSensitive(detail.node)) {
        return { text: `No knowledge node with id "${id}".`, isError: true }
      }
      const head = `${renderNode(detail.node)}  (id: ${detail.node.id})`
      // Index the visible neighbors by id (privacy/secret gate applied once),
      // then walk the EDGES — which carry the relation name + direction — so the
      // agent sees HOW things connect, not just a flat list of nearby nodes.
      const byId = new Map(
        detail.neighbors
          .filter((n) => (allowPrivate || !n.ownerPrivate) && !isSensitive(n))
          .map((n) => [n.id, n] as const)
      )
      // Strongest (most-reinforced) relationships first.
      const edges = [...detail.edges].sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0))
      const lines: string[] = []
      let hitCap = false
      for (const e of edges) {
        if (lines.length >= MAX_NEIGHBOR_ROWS) { hitCap = true; break }
        const outgoing = e.sourceId === detail.node.id
        const other = byId.get(outgoing ? e.targetId : e.sourceId)
        if (!other) continue // neighbor filtered out (private/secret) or missing
        const arrow = outgoing ? '→' : '←'
        lines.push(`${arrow} ${humanizeRel(e.rel)} · ${renderNode(other)}  (id: ${other.id})`)
      }
      if (lines.length === 0) return { text: `${head}\n(no related nodes)` }
      const more = hitCap ? `\n… more connections omitted (showing the ${MAX_NEIGHBOR_ROWS} strongest).` : ''
      return { text: `${head}\nConnections (→ from this node, ← into this node):\n${lines.join('\n')}${more}` }
    }
  }

  return [searchKnowledge, knowledgeNeighbors]
}
