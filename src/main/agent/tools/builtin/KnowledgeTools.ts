import { createLogger } from '@shared/logger'
import { isOwnerWorkspace, isWorkspaceId, type WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import { groupScope, personScope, sqlScopesFor } from '../../../knowledge/scopeResolver'
import type { IKnowledgeService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'

const log = createLogger('tools:knowledge')

/** Maximum search hits returned per call */
const MAX_SEARCH_LIMIT = 20
const DEFAULT_SEARCH_LIMIT = 10

function resolveToolScope(input: Record<string, unknown>): {
  workspace: WorkspaceId
  isOwner: boolean
  conversationId?: string
  /**
   * The per-conversation KG scope (`whatsapp#<jid>`) for a NON-owner WhatsApp
   * caller, derived from `__conversationId` exactly the way
   * MemoryTools.resolveScope derives its per-contact/group scope (group when
   * the id ends `@g.us`, person otherwise) and translated to the SQL scope
   * form the KG service keys nodes by (see `sqlScopesFor`). Undefined for
   * owner surfaces (their search is cross-workspace and ignores it) and when
   * no conversation id was supplied — the caller then searches the bare
   * workspace scope only, never another contact's thread.
   */
  conversationScope?: string
} {
  const rawWs = input.__workspace
  const conversationId = typeof input.__conversationId === 'string' ? input.__conversationId.trim() : undefined
  if (!isWorkspaceId(rawWs)) {
    return { workspace: 'whatsapp', isOwner: false, conversationId }
  }
  const workspace: WorkspaceId = rawWs
  const scopeKey = typeof input.__scope === 'string' ? input.__scope.trim() : ''
  const isWaMaster =
    workspace === 'whatsapp' &&
    (isMasterConversation(conversationId) ||
      scopeKey === 'whatsapp#wa-master' ||
      scopeKey.endsWith('#wa-master') ||
      input.__ownerRelay === true)
  const isOwner = isOwnerWorkspace(workspace) || isWaMaster || input.__ownerRelay === true
  let conversationScope: string | undefined
  if (workspace === 'whatsapp' && !isOwner && conversationId) {
    const logical = conversationId.endsWith('@g.us') ? groupScope(conversationId) : personScope(conversationId)
    conversationScope = sqlScopesFor(logical).scopes[0]
  }
  return { workspace, isOwner, conversationId, conversationScope }
}

/**
 * Construct the Knowledge Graph tools:
 *   • search_knowledge — hybrid (lexical + semantic) search over KG nodes
 *   • knowledge_neighbors — traverse graph edges and immediate neighbors around a specific node
 *   • verify_knowledge — confirm or refute a knowledge node based on verified evidence
 */
export function createKnowledgeTools(knowledge: IKnowledgeService): Tool[] {
  const searchKnowledge: Tool = {
    name: 'search_knowledge',
    description:
      'Search the durable Knowledge Graph for structured facts, decisions, preferences, projects, ' +
      'people, and technical knowledge. Bounded to the current workspace scope (owner graph for ' +
      'assistant/code/telegram; isolated contact/group scope for WhatsApp). Use this on-demand when ' +
      'you need to recall specific historical facts or decisions rather than guessing.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 15_000,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query or concept (e.g. "coding style", "database migration rule", "Alice preference").'
        },
        type: {
          type: 'string',
          description: 'Optional node type filter: "preference", "decision", "project", "person", "fact", "topic", "url", "document".'
        },
        limit: {
          type: 'number',
          description: `Max results to return (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT}).`
        }
      },
      required: ['query']
    },
    async run(input): Promise<ToolResult> {
      const query = typeof input.query === 'string' ? input.query.trim() : ''
      if (!query) {
        return { text: 'Provide a non-empty `query` to search knowledge.', isError: true }
      }

      const { workspace, isOwner, conversationScope } = resolveToolScope(input)
      const limit = Math.min(
        MAX_SEARCH_LIMIT,
        Math.max(1, typeof input.limit === 'number' ? Math.floor(input.limit) : DEFAULT_SEARCH_LIMIT)
      )
      const typeFilter = typeof input.type === 'string' && input.type.trim() ? input.type.trim() : undefined

      try {
        const nodes = await knowledge.searchSemantic(query, {
          workspace: isOwner ? (isOwnerWorkspace(workspace) ? workspace : 'assistant') : workspace,
          allowPrivate: isOwner,
          // Per-conversation scope: without it an external WhatsApp thread
          // searched the bare 'whatsapp' scope only and never saw its own
          // per-JID (`whatsapp#<jid>`) nodes. Owner callers ignore it
          // (cross-workspace search), so it is passed unconditionally here.
          ...(conversationScope ? { scope: conversationScope } : {})
        })

        const filtered = typeFilter ? nodes.filter((n) => n.type === typeFilter) : nodes
        const capped = filtered.slice(0, limit)

        if (capped.length === 0) {
          return { text: `No knowledge nodes found matching "${query}" in workspace [${workspace}].` }
        }

        const lines = [`Found ${capped.length} knowledge hit(s) in workspace [${workspace}]:\n`]
        for (const n of capped) {
          lines.push(`• [${n.type}] "${n.name}" (confidence: ${Math.round(n.confidence * 100)}%)`)
          if (n.summary) lines.push(`  Summary: ${n.summary}`)
          lines.push(`  ID: ${n.id} | Scope: ${n.scope} | Mentions: ${n.mentionCount}`)
        }

        return { text: lines.join('\n') }
      } catch (err) {
        log.warn('search_knowledge failed:', err)
        return { text: `Knowledge search failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  const knowledgeNeighbors: Tool = {
    name: 'knowledge_neighbors',
    description:
      'Explore relationships connected to a knowledge node (e.g. DERIVED_FROM, MENTIONED_IN, PREFERS, ' +
      'PART_OF_PROJECT, SUPERSEDES). Returns the node detail, connected edges, provenance sources, and neighbor nodes.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: 'The ID of the knowledge node to inspect (e.g. "pref:typescript", "node-123").'
        }
      },
      required: ['nodeId']
    },
    async run(input): Promise<ToolResult> {
      const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : ''
      if (!nodeId) {
        return { text: 'Provide a valid `nodeId`.', isError: true }
      }

      const { workspace, isOwner, conversationScope } = resolveToolScope(input)
      try {
        const detail = knowledge.node(nodeId, isOwner ? undefined : {
          workspace,
          // Thread the exact conversation scope: the service admits ONLY
          // nodes in {workspace, conversationScope} for an external caller,
          // so a thread can no longer walk a known id into another contact's
          // nodes (the old prefix-wide gate admitted all `whatsapp#*`).
          ...(conversationScope ? { scope: conversationScope } : {})
        })

        if (!detail) {
          return { text: `Node "${nodeId}" not found or not accessible within workspace [${workspace}].`, isError: true }
        }

        const { node, edges, sources, neighbors } = detail
        const lines = [
          `Node: [${node.type}] "${node.name}" (ID: ${node.id})`,
          `Scope: ${node.scope} | Verified: ${node.verifiedAt ? new Date(node.verifiedAt).toISOString() : 'no'}`
        ]
        if (node.summary) lines.push(`Summary: ${node.summary}`)

        if (edges.length > 0) {
          lines.push(`\nRelationships (${edges.length}):`)
          for (const e of edges) {
            const dir = e.sourceId === node.id ? `-[${e.rel}]-> ${e.targetId}` : `<-[${e.rel}]- ${e.sourceId}`
            lines.push(`  • ${dir} (scope: ${e.scope})`)
          }
        } else {
          lines.push('\nRelationships: none connected.')
        }

        if (neighbors && neighbors.length > 0) {
          lines.push(`\nNeighbors (${neighbors.length}):`)
          for (const nb of neighbors) {
            lines.push(`  • [${nb.type}] "${nb.name}" (${nb.id})`)
          }
        }

        if (sources && sources.length > 0) {
          lines.push(`\nProvenance Sources (${sources.length}):`)
          for (const s of sources) {
            lines.push(`  • [${s.sourceKind}] ${s.sourceRef}`)
          }
        }

        return { text: lines.join('\n') }
      } catch (err) {
        log.warn('knowledge_neighbors failed:', err)
        return { text: `Could not retrieve neighbors: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  const verifyKnowledge: Tool = {
    name: 'verify_knowledge',
    description:
      'Update the verification status of a knowledge node when new evidence confirms or refutes ' +
      'an assumption or fact.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: false,
    timeoutMs: 10_000,
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: 'The ID of the node to verify.'
        },
        outcome: {
          type: 'string',
          enum: ['confirmed', 'refuted'],
          description: 'Verification outcome: "confirmed" resets decay and records check; "refuted" supersedes/invalidates fact.'
        },
        note: {
          type: 'string',
          description: 'Optional verification note or reason.'
        }
      },
      required: ['nodeId', 'outcome']
    },
    async run(input): Promise<ToolResult> {
      const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : ''
      const rawOutcome = typeof input.outcome === 'string' ? input.outcome.trim() : ''
      const note = typeof input.note === 'string' ? input.note.trim() : undefined
      if (!nodeId || (rawOutcome !== 'confirmed' && rawOutcome !== 'refuted')) {
        return { text: 'Provide `nodeId` and `outcome` ("confirmed" or "refuted").', isError: true }
      }
      const outcome: 'confirmed' | 'refuted' = rawOutcome

      const { workspace, isOwner } = resolveToolScope(input)
      if (!isOwner) {
        return { text: 'Permission denied: only owner workspaces can verify knowledge facts.', isError: true }
      }

      try {
        if (!knowledge.verify) {
          return { text: 'Verification is not supported on this knowledge store.', isError: true }
        }

        const res = knowledge.verify(nodeId, outcome, { workspace, note })
        return { text: `Knowledge node "${nodeId}" verification updated to "${outcome}": ${res.detail}` }
      } catch (err) {
        log.warn('verify_knowledge failed:', err)
        return { text: `Verification failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  return [searchKnowledge, knowledgeNeighbors, verifyKnowledge]
}
