import type { IKnowledgeService, ToolResult } from '../../../contracts'
import type { Tool } from '../../types'
import type { KgNode } from '@shared/ipc'
import { OWNER_WORKSPACE_IDS, WORKSPACE_IDS, isOwnerWorkspace, type WorkspaceId } from '@shared/types'
import { evidenceParts, renderProvenance } from '../../../knowledge/evidence'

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
 * applied here, via the SHARED `isOwnerWorkspace` predicate — the owner surfaces
 * (assistant/code/telegram) may see owner-private nodes; the external
 * whatsapp surface (a different person) never does.
 * Secret-flagged nodes are always excluded. The conversation scope/workspace is
 * injected by the orchestrator as `__workspace`/`__scope`, so the model never
 * has to reason about it.
 */

/** Nodes the extractor flagged as holding a secret must never surface. */
function isSensitive(n: KgNode): boolean {
  return n.props?.sensitive === true
}

/**
 * The workspace this tool call is running on, as injected by the orchestrator.
 * `undefined` when it can't be resolved — which the service treats as an
 * external surface (fails CLOSED), matching how {@link allowsPrivate} already
 * denies private reads in that case.
 */
function callerWorkspace(input: Record<string, unknown>): WorkspaceId | undefined {
  const ws = String(input.__workspace ?? input.__scope ?? '')
  return WORKSPACE_IDS.find((w) => w === ws)
}

/** Owner surfaces may read owner-private knowledge; the whatsapp contact
 *  surface cannot. */
function allowsPrivate(input: Record<string, unknown>): boolean {
  // Prefer the explicit workspace the orchestrator injects; fall back to the
  // scope (subagents inject `__scope: <workspace>`). Classification comes from
  // the SHARED predicate so this gate can never drift from the ones in
  // KnowledgeService / the profile + recipe services (it previously omitted
  // `studio`). Unresolvable input fails CLOSED.
  return isOwnerWorkspace(String(input.__workspace ?? input.__scope ?? ''))
}

/** Compact one node to a prompt-friendly cell: `[type] name — summary`. No
 *  leading bullet — callers add their own `-` / arrow prefix. */
function renderNode(n: KgNode): string {
  const summary = (n.summary ?? '').trim().replace(/\s+/g, ' ')
  const clipped = summary.length > 200 ? `${summary.slice(0, 197)}…` : summary
  return `[${n.type}] ${n.name}${clipped ? ` — ${clipped}` : ''}`
}

/**
 * `(id: … · conf 0.65 · stale 18d · ×3)` — the id the agent needs to follow up,
 * plus the EVIDENCE it needs to weigh the fact.
 *
 * Without this the model received a bare assertion and had no way to tell a
 * freshly-observed file path from a nine-month-old remark someone made in chat,
 * so it could only either trust everything or trust nothing. `evidenceParts`
 * emits only signals that carry information, so a fresh, confident, single-
 * mention node still renders as just `(id: …)` and costs nothing extra.
 */
function renderRef(n: KgNode): string {
  return `(${[`id: ${n.id}`, ...evidenceParts(n)].join(' · ')})`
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
      'Search your long-term KNOWLEDGE GRAPH — the durable record of what you did and learned across EVERY ' +
      'workspace (people, preferences, projects, decisions, files, tools). Matches on keywords AND meaning, so ' +
      'wording need not match the stored note; ask in natural language ("what did we decide about the voice ' +
      'pipeline"). WHEN: you need a detail not already in context — who someone is, a past decision, what was ' +
      'already tried, how the owner likes something done. RECALL only; remember_* writes. RETURNS: top nodes as ' +
      '"[type] name — summary (id: … · conf 0.65 · stale 18d · ×3)" — WEIGH that evidence: `conf` is how ' +
      'established the fact is (shown only when below 0.95), `stale Nd` means it has outlived the shelf life ' +
      'of its kind and should be re-checked against the real source before you act on it, `Nd` is its age, ' +
      'and `×N` is how many times it was seen. Call knowledge_neighbors(id) to see how one connects AND where ' +
      'it came from.',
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
      // HYBRID retrieval (lexical + LOCAL semantic), cross-workspace on owner
      // surfaces so "what have I done about X" spans every workspace rather than
      // only the current one. The service applies the privacy/secret gate; the
      // filter below is kept as a defensive second pass (and covers the lexical
      // fallback path for a service without semantic support).
      //
      // Falls back to the pure-lexical `search` when the service predates
      // `searchSemantic` (older test doubles / custom implementations), so the
      // tool never hard-fails on a missing capability.
      const workspace = callerWorkspace(input)
      // The conversation scope matters only on an EXTERNAL surface, where it is
      // the one scope besides the bare workspace that the surface may read (its
      // own thread). Passing it is what lets a contact recall its own history
      // without the service having to widen to a `whatsapp#` prefix — which
      // would expose every OTHER contact's nodes.
      const scope = typeof input.__scope === 'string' ? input.__scope.trim() : ''
      const hits = (
        typeof knowledge.searchSemantic === 'function'
          ? await knowledge.searchSemantic(query, {
              limit: limit * 3,
              allowPrivate,
              ...(workspace ? { workspace } : {}),
              ...(scope ? { scope } : {}),
              ...(type ? { types: [type] } : {})
            })
          : knowledge.search(query, {
              includePrivate: allowPrivate,
              limit: limit * 3,
              ...(type ? { types: [type] } : {})
            })
      )
        .filter((n) => (allowPrivate || !n.ownerPrivate) && !isSensitive(n))
        .slice(0, limit)
      if (hits.length === 0) {
        const ofType = type ? ` of type "${type}"` : ''
        return { text: `No knowledge${ofType} found for "${query}". It may not have been learned yet${type ? ' — try again without the type filter' : ''}.` }
      }
      const lines = hits.map((n) => `- ${renderNode(n)}  ${renderRef(n)}`)
      const anyStale = hits.some((n) => evidenceParts(n).some((p) => p.startsWith('stale')))
      // knowledge_neighbors and verify_knowledge are LAZY (the `extras` group), so
      // this result is where they are disclosed: the moment the agent holds an id
      // worth expanding or a stale fact worth re-checking. verify_knowledge is
      // owner-surface only — a contact-facing surface is never pointed at it.
      const canVerify = workspace === undefined || isOwnerWorkspace(workspace)
      return {
        text:
          `Knowledge matches for "${query}"${type ? ` (type: ${type})` : ''}:\n${lines.join('\n')}\n\n` +
          'Call knowledge_neighbors(id) on any result to see its relationships and where it came from ' +
          '(extras group: load_tools(groups:["extras"]) if it is not in your tools).' +
          // Only say this when it applies — a blanket warning on every result set
          // would be ignored within a few turns.
          (anyStale
            ? '\nNOTE: an entry marked `stale` has outlived the shelf life of its kind (config and file ' +
              'facts rot fastest). Treat it as a LEAD, not a fact: re-check it against the real source ' +
              'before you act on it.' +
              (canVerify
                ? ' Then record what you found with verify_knowledge(id, outcome:"confirmed"|"refuted") — ' +
                  'also in extras — so the graph learns from the check.'
                : '')
            : '')
      }
    }
  }

  const knowledgeNeighbors: Tool = {
    name: 'knowledge_neighbors',
    description:
      'Expand ONE knowledge-graph node into its immediate RELATIONS — how it connects to the people, projects, ' +
      'files, decisions, and facts around it, with each relationship NAMED and DIRECTED. WHEN: search_knowledge ' +
      'returned an id and you want the surrounding context (e.g. what a person works on, which decisions touch a ' +
      'file) — or when you need to know WHY you believe something before acting on it. RETURNS: the node plus an ' +
      '"evidence:" line naming the sources it came from and how direct each was (observed = a real tool call or ' +
      'file read; owner-stated; from chat; contact-stated), then one line per connection as ' +
      '"→ works on · [type] name (id: …)" where → is a relation FROM this node and ← is a relation INTO it, ' +
      'strongest relationships first.',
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
      // Pass the calling workspace so the SCOPE boundary is enforced inside the
      // service (same rule search_knowledge gets in SQL). Without it this
      // direct-id read was the way around scope gating entirely: most owner
      // knowledge — session topics, the project node's absolute path, file and
      // url nodes — is stored NON-private, so the `ownerPrivate` check below is
      // not on its own a containment boundary.
      const detail = knowledge.node(id, { workspace: callerWorkspace(input) })
      if (!detail) return { text: `No knowledge node with id "${id}".`, isError: true }
      // Gate the node itself: a contact thread must not read an owner-private
      // node even by direct id.
      if ((!allowPrivate && detail.node.ownerPrivate) || isSensitive(detail.node)) {
        return { text: `No knowledge node with id "${id}".`, isError: true }
      }
      // Provenance comes free here: `node()` already loaded it for this detail
      // read, so no extra query. It is [] on an external surface by design.
      const provenance = renderProvenance(detail.sources)
      const head = `${renderNode(detail.node)}  ${renderRef(detail.node)}${provenance ? `\n${provenance}` : ''}`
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

  /**
   * The WRITE half of evidence-grounded recall.
   *
   * Without this the agent could see that a fact was stale and still had only two
   * options: trust it anyway, or ignore it — and either way the graph never
   * learned. Now a check has somewhere to go, so recall improves with use instead
   * of decaying forever.
   */
  const verifyKnowledge: Tool = {
    name: 'verify_knowledge',
    description:
      'Record the OUTCOME of checking a knowledge fact against reality — use this after you actually looked. ' +
      'WHEN: a `search_knowledge` result was marked `stale` (or you had reason to doubt it) and you have now ' +
      'read the real source. outcome:"confirmed" resets its freshness and raises confidence; ' +
      'outcome:"refuted" retires it so it stops being recalled (it is kept as history, not deleted) — pass ' +
      '`supersededBy` when another node now holds the correct value. Do NOT call this on a guess: only after ' +
      'a real check, or you will make a wrong fact look verified.',
    // OWNER surfaces only. A contact-facing surface must never be able to
    // invalidate or "confirm" the owner's knowledge (memory poisoning).
    workspaces: [...OWNER_WORKSPACE_IDS],
    // Refuting retires a fact, so this mutates durable memory → approval-gated.
    destructive: true,
    approvalReason: (input) => {
      const outcome = String(input.outcome ?? '')
      return outcome === 'refuted'
        ? `Retire knowledge node ${String(input.id ?? '')} as no longer true (kept as history).`
        : `Mark knowledge node ${String(input.id ?? '')} as re-verified now.`
    },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The node id from a search_knowledge / knowledge_neighbors result.' },
        outcome: {
          type: 'string',
          enum: ['confirmed', 'refuted'],
          description: '"confirmed" = you checked and it still holds. "refuted" = you checked and it is wrong/outdated.'
        },
        note: { type: 'string', description: 'Optional: what you checked against (recorded as provenance).' },
        supersededBy: { type: 'string', description: 'Optional: the node id that now holds the correct value.' }
      },
      required: ['id', 'outcome']
    },
    async run(input): Promise<ToolResult> {
      const id = String(input.id ?? '').trim()
      const outcome = String(input.outcome ?? '').trim()
      if (!id) return { text: 'Provide the `id` of the node you checked.', isError: true }
      if (outcome !== 'confirmed' && outcome !== 'refuted') {
        return { text: 'Provide `outcome` as either "confirmed" or "refuted".', isError: true }
      }
      if (typeof knowledge.verify !== 'function') {
        return { text: 'This build cannot record knowledge verification.', isError: true }
      }
      const note = typeof input.note === 'string' ? input.note.trim() : ''
      const supersededBy = typeof input.supersededBy === 'string' ? input.supersededBy.trim() : ''
      const res = knowledge.verify(id, outcome, {
        ...(callerWorkspace(input) ? { workspace: callerWorkspace(input) } : {}),
        ...(note ? { note } : {}),
        ...(supersededBy ? { supersededBy } : {})
      })
      return { text: res.detail, isError: !res.ok }
    }
  }

  return [searchKnowledge, knowledgeNeighbors, verifyKnowledge]
}
