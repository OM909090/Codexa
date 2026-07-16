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
 * PRIVACY: the same rule the injected block enforces (KnowledgeService.ts:171)
 * is applied here — only the owner-facing workspaces (assistant/code) may see
 * owner-private nodes; isolated per-person threads (whatsapp/telegram) never do.
 * Secret-flagged nodes are always excluded. The conversation scope/workspace is
 * injected by the orchestrator as `__workspace`/`__scope`, so the model never
 * has to reason about it.
 */

/** Nodes the extractor flagged as holding a secret must never surface. */
function isSensitive(n: KgNode): boolean {
  return n.props?.sensitive === true
}

/** Owner-facing workspaces may read owner-private knowledge; contacts cannot. */
function allowsPrivate(input: Record<string, unknown>): boolean {
  // Prefer the explicit workspace the orchestrator injects; fall back to the
  // scope (subagents inject `__scope: <workspace>`). A per-person thread scope
  // carries a '#', which is never an owner-facing workspace, so it stays gated.
  const ws = String(input.__workspace ?? input.__scope ?? '')
  return ws === 'assistant' || ws === 'code'
}

/** Compact one node to a single prompt-friendly line. */
function renderNode(n: KgNode): string {
  const summary = (n.summary ?? '').trim().replace(/\s+/g, ' ')
  const clipped = summary.length > 200 ? `${summary.slice(0, 197)}…` : summary
  return `- [${n.type}] ${n.name}${clipped ? ` — ${clipped}` : ''}`
}

export function createKnowledgeTools(knowledge: IKnowledgeService): Tool[] {
  const searchKnowledge: Tool = {
    name: 'search_knowledge',
    description:
      'Look up a fact from your long-term KNOWLEDGE GRAPH — the durable, cross-session memory built from every ' +
      'past conversation, task, contact, and project (people, preferences, projects, decisions, files, tools). ' +
      'WHEN: mid-task you need a specific detail that is NOT already in your context — who someone is, a past ' +
      'decision, a project fact, how the owner likes something done. This is RECALL of established knowledge, ' +
      'distinct from remember_* (which WRITES new facts) and from the short-term chat window. RETURNS: the top ' +
      'matching nodes as "[type] name — summary" lines, plus their ids for knowledge_neighbors expansion.',
    workspaces: 'all',
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What you are trying to recall (names, topics, keywords).' },
        limit: { type: 'number', description: 'Max results to return (default 8, max 20).' }
      },
      required: ['query']
    },
    async run(input): Promise<ToolResult> {
      const query = String(input.query ?? '').trim()
      if (!query) return { text: 'Provide a query describing what to recall.', isError: true }
      const allowPrivate = allowsPrivate(input)
      const limit = Math.max(1, Math.min(20, Number(input.limit) || 8))
      // Over-fetch a little so post-filtering (privacy + secrets) still fills
      // the requested limit, then apply the same gate the injected block uses.
      const hits = knowledge
        .search(query, { includePrivate: allowPrivate, limit: limit * 3 })
        .filter((n) => (allowPrivate || !n.ownerPrivate) && !isSensitive(n))
        .slice(0, limit)
      if (hits.length === 0) {
        return { text: `No knowledge found for "${query}". It may not have been learned yet.` }
      }
      const lines = hits.map((n) => `${renderNode(n)}  (id: ${n.id})`)
      return { text: `Knowledge matches for "${query}":\n${lines.join('\n')}` }
    }
  }

  const knowledgeNeighbors: Tool = {
    name: 'knowledge_neighbors',
    description:
      'Expand ONE knowledge-graph node into its immediate relations — the facts, people, projects, or files ' +
      'directly connected to it. WHEN: search_knowledge returned a node id and you want the surrounding context ' +
      '(e.g. what project a person is tied to, what decisions relate to a file). RETURNS: the node plus its ' +
      'first-hop neighbors as "[type] name — summary" lines.',
    workspaces: 'all',
    destructive: false,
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
      const neighbors = detail.neighbors
        .filter((n) => (allowPrivate || !n.ownerPrivate) && !isSensitive(n))
      const head = renderNode(detail.node)
      if (neighbors.length === 0) return { text: `${head}\n(no related nodes)` }
      const lines = neighbors.map((n) => `${renderNode(n)}  (id: ${n.id})`)
      return { text: `${head}\nRelated:\n${lines.join('\n')}` }
    }
  }

  return [searchKnowledge, knowledgeNeighbors]
}
