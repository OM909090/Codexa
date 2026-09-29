import type { FabricHit, IKnowledgeFabric, IKnowledgeService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { KgNode } from '@shared/ipc'
import { OWNER_WORKSPACE_IDS, WORKSPACE_IDS, isOwnerWorkspace, type WorkspaceId } from '@shared/types'

/**
 * KNOWLEDGE FABRIC tools — the agent-facing door over the LightRAG + Qdrant +
 * SQLite fabric (see KnowledgeFabric). These COMPLEMENT the existing graph tools
 * (`search_knowledge` / `knowledge_neighbors` / `verify_knowledge` / `recall`):
 *
 *   • `knowledge_query`     — the primary fused recall: graph relationships
 *                             (LightRAG) + hybrid vectors (Qdrant) + the built-in
 *                             SQLite graph, RRF-fused, each hit carrying WHEN it
 *                             was learned, WHICH workspace + session it came from,
 *                             and its provenance — plus a graph-aware synthesis.
 *   • `knowledge_recent`    — what was learned/changed recently (owner only).
 *   • `knowledge_workspace` — what the graph knows in one workspace (owner only).
 *
 * Scope/privacy is enforced exactly as elsewhere: the shared `isOwnerWorkspace`
 * predicate gates owner-private + cross-workspace recall; an external surface is
 * confined to its own workspace + thread and never sees the LightRAG synthesis
 * (that store is not scope-partitioned). `__workspace` / `__scope` are injected by
 * the orchestrator, so the model never reasons about them.
 */

const DAY_MS = 86_400_000

function callerWorkspace(input: Record<string, unknown>): WorkspaceId | undefined {
  const ws = String(input.__workspace ?? input.__scope ?? '')
  return WORKSPACE_IDS.find((w) => w === ws)
}

function allowsPrivate(input: Record<string, unknown>): boolean {
  return isOwnerWorkspace(String(input.__workspace ?? input.__scope ?? ''))
}

/** Absolute short date (`2026-08-30`) from an epoch-ms stamp; '' when absent. */
function humanWhen(ts?: number): string {
  if (!ts || ts <= 0) return ''
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)
}

function shortSession(id?: string): string {
  if (!id) return ''
  return id.length > 12 ? `${id.slice(0, 10)}…` : id
}

function clip(text: string | undefined, max: number): string {
  const s = (text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** `[backend] title — snippet  (in code · session … · 2026-08-30 · provenance)`. */
function renderFabricHit(h: FabricHit): string {
  const tag = h.backend === 'graphrag' ? 'graph' : h.backend === 'vector' ? 'vector' : 'graph-db'
  const origin = [
    h.workspace ? `in ${h.workspace}` : '',
    h.sessionId ? `session ${shortSession(h.sessionId)}` : '',
    humanWhen(h.when),
    h.provenance ?? ''
  ]
    .filter(Boolean)
    .join(' · ')
  const body = clip(h.snippet, 200)
  return `- [${tag}] ${h.title}${body ? ` — ${body}` : ''}${origin ? `  (${origin})` : ''}`
}

/** One recent/workspace KG node row, with its origin scope + when. */
function renderNodeRow(n: KgNode): string {
  const when = humanWhen(n.verifiedAt ?? n.updatedAt)
  const where = n.scope && n.scope !== 'global' ? `in ${n.scope}` : n.scope === 'global' ? 'global' : ''
  const meta = [`id: ${n.id}`, where, when].filter(Boolean).join(' · ')
  const body = clip(n.summary, 160)
  return `- [${n.type}] ${n.name}${body ? ` — ${body}` : ''}  (${meta})`
}

export function createKnowledgeFabricTools(fabric: IKnowledgeFabric, knowledge: IKnowledgeService): Tool[] {
  const knowledgeQuery: Tool = {
    name: 'knowledge_query',
    description:
      'Ask your whole long-term memory a question and get ONE fused, evidence-grounded answer. This searches your ' +
      'knowledge GRAPH relationships (LightRAG), your hybrid semantic+keyword VECTORS (Qdrant), and the built-in ' +
      'graph together, then ranks the results. WHEN: any "how did I / what do I know about / what depends on / what ' +
      'did we decide about X" question — it is the deepest recall door. RETURNS: a short graph-aware SYNTHESIS ' +
      '(when available) followed by ranked hits as "[graph|vector|graph-db] title — snippet (in <workspace> · ' +
      'session … · <date> · provenance)", so you can see WHEN each fact was learned, WHERE it came from, and WHY ' +
      'you believe it. RECALL only. If the fabric is off/unavailable it transparently answers from the built-in graph.',
    workspaces: 'all',
    destructive: false,
    parallelSafe: true,
    // The fabric bounds its own LightRAG synthesis leg (settings.lightrag
    // .queryTimeoutMs + margin) and always returns the fast structured hits, so
    // this only needs headroom ABOVE that budget — the default 30s registry
    // timeout would otherwise abort a slow graph synthesis (the reported failure).
    timeoutMs: 45_000,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The question or topic to recall (natural language is fine).' },
        type: {
          type: 'string',
          description:
            'Optional filter to ONE node kind: person | project | decision | fact | topic | organization | file | ' +
            'tool | url | event | service | technology. Omit to search everything.'
        },
        limit: { type: 'number', description: 'Max ranked hits to return (default 8, max 20).' }
      },
      required: ['query']
    },
    async run(input): Promise<ToolResult> {
      const query = String(input.query ?? '').trim()
      if (!query) return { text: 'Provide a query describing what to recall.', isError: true }
      const limit = Math.max(1, Math.min(20, Number(input.limit) || 8))
      const type = typeof input.type === 'string' && input.type.trim() ? input.type.trim().toLowerCase() : undefined
      const workspace = callerWorkspace(input)
      const scope = typeof input.__scope === 'string' ? input.__scope.trim() : ''
      const res = await fabric.retrieve(query, {
        limit,
        allowPrivate: allowsPrivate(input),
        ...(workspace ? { workspace } : {}),
        ...(scope ? { scope } : {}),
        ...(type ? { types: [type] } : {})
      })

      const sections: string[] = []
      if (res.answer && res.answer.trim()) {
        sections.push(`Synthesis (knowledge graph):\n${res.answer.trim()}`)
      }
      if (res.hits.length > 0) {
        sections.push(`Evidence for "${query}":\n${res.hits.map(renderFabricHit).join('\n')}`)
      }
      if (sections.length === 0) {
        const looked = res.consulted.length > 0 ? res.consulted.join(', ') : 'the built-in graph'
        const blocked =
          res.unavailable.length > 0 ? ` Not consulted (unavailable): ${res.unavailable.join(', ')}.` : ''
        return { text: `No knowledge found for "${query}". Searched: ${looked}.${blocked} It may not have been learned yet.` }
      }
      const note =
        res.unavailable.length > 0
          ? `\n\n(Backends not consulted this call: ${res.unavailable.join(', ')} — recall used ${res.consulted.join(', ') || 'the built-in graph'}.)`
          : ''
      return { text: `${sections.join('\n\n')}${note}` }
    }
  }

  const knowledgeRecent: Tool = {
    name: 'knowledge_recent',
    description:
      'List what you learned or updated RECENTLY across your workspaces, newest first — a chronological window into ' +
      'the knowledge graph. WHEN: "what have I been working on / what did I learn this week / what changed lately". ' +
      'RETURNS: rows as "[type] name — summary (id: … · in <scope> · <date>)". Owner surfaces only.',
    workspaces: [...OWNER_WORKSPACE_IDS],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Look back this many days (default 14, max 365).' },
        type: { type: 'string', description: 'Optional node-type filter (person | project | decision | fact | …).' },
        limit: { type: 'number', description: 'Max rows (default 15, max 50).' }
      }
    },
    async run(input): Promise<ToolResult> {
      if (!allowsPrivate(input)) return { text: 'Recent-knowledge is only available on your own surfaces.', isError: true }
      const days = Math.max(1, Math.min(365, Number(input.days) || 14))
      const limit = Math.max(1, Math.min(50, Number(input.limit) || 15))
      const type = typeof input.type === 'string' && input.type.trim() ? input.type.trim().toLowerCase() : undefined
      const since = Date.now() - days * DAY_MS
      const { graph } = knowledge.graph({
        since,
        includePrivate: true,
        limit: Math.max(limit * 2, 40),
        ...(type ? { types: [type] } : {})
      })
      // graph() ranks by connectivity; re-sort by recency for a "recent" view.
      const rows = [...graph.nodes]
        .filter((n) => n.props?.sensitive !== true && n.props?.owner !== true)
        .sort((a, b) => (b.verifiedAt ?? b.updatedAt) - (a.verifiedAt ?? a.updatedAt))
        .slice(0, limit)
      if (rows.length === 0) {
        return { text: `Nothing new in the last ${days} day(s)${type ? ` of type "${type}"` : ''}.` }
      }
      return { text: `Learned/updated in the last ${days} day(s):\n${rows.map(renderNodeRow).join('\n')}` }
    }
  }

  const knowledgeWorkspace: Tool = {
    name: 'knowledge_workspace',
    description:
      'Summarize what the knowledge graph knows within ONE workspace — a census by type plus the most-connected ' +
      'entities. WHEN: "what do I know in the code workspace / what is this workspace about". RETURNS: a per-type ' +
      'count line, then top entities as "[type] name — summary (id: … · <date>)". Owner surfaces only.',
    workspaces: [...OWNER_WORKSPACE_IDS],
    destructive: false,
    parallelSafe: true,
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: 'Which workspace to summarize (assistant | code | telegram). Defaults to the current one.'
        },
        limit: { type: 'number', description: 'Max top entities to list (default 12, max 30).' }
      }
    },
    async run(input): Promise<ToolResult> {
      if (!allowsPrivate(input)) return { text: 'Workspace knowledge is only available on your own surfaces.', isError: true }
      const requested = typeof input.workspace === 'string' ? input.workspace.trim() : ''
      const target = (WORKSPACE_IDS.find((w) => w === requested) ?? callerWorkspace(input)) as WorkspaceId | undefined
      if (!target) return { text: 'Could not resolve which workspace to summarize.', isError: true }
      const limit = Math.max(1, Math.min(30, Number(input.limit) || 12))
      const { graph } = knowledge.graph({ workspaces: [target], includePrivate: true, limit: Math.max(limit * 4, 80) })
      const nodes = graph.nodes.filter((n) => n.props?.sensitive !== true)
      if (nodes.length === 0) return { text: `The knowledge graph has nothing recorded for the "${target}" workspace yet.` }
      const byType = new Map<string, number>()
      for (const n of nodes) byType.set(n.type, (byType.get(n.type) ?? 0) + 1)
      const census = [...byType.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([t, c]) => `${t} ×${c}`)
        .join(', ')
      const top = [...nodes]
        .sort((a, b) => b.mentionCount - a.mentionCount || (b.verifiedAt ?? b.updatedAt) - (a.verifiedAt ?? a.updatedAt))
        .slice(0, limit)
      return {
        text:
          `Knowledge in the "${target}" workspace (sampled ${nodes.length} nodes): ${census}.\n` +
          `Top entities:\n${top.map(renderNodeRow).join('\n')}`
      }
    }
  }

  return [knowledgeQuery, knowledgeRecent, knowledgeWorkspace]
}
