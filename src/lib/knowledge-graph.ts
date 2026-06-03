/**
 * Knowledge Graph — extracted from agent-engine.ts
 * Lightweight semantic index of entities and relations discovered during sessions.
 * Future: replace with vector DB or graph DB backend.
 */

export interface KnowledgeNode {
  id: string
  label: string
  type: 'file' | 'symbol' | 'concept' | 'dependency'
  mentions: number
  firstSeen: number
  lastSeen: number
}

interface KnowledgeEdge {
  source: string
  target: string
  relation: string
  weight: number
}

const knowledgeGraphs = new Map<string, { nodes: Map<string, KnowledgeNode>; edges: KnowledgeEdge[] }>()

const MAX_KNOWLEDGE_GRAPHS = 50
const GRAPH_TTL_MS = 30 * 60 * 1000 // 30 minutes

function evictOldKnowledgeGraphs() {
  if (knowledgeGraphs.size <= MAX_KNOWLEDGE_GRAPHS) return
  const entries = Array.from(knowledgeGraphs.entries())
  const now = Date.now()
  // Remove graphs older than TTL
  for (const [key, g] of entries) {
    let latest = 0
    for (const node of g.nodes.values()) {
      if (node.lastSeen > latest) latest = node.lastSeen
    }
    if (now - latest > GRAPH_TTL_MS) {
      knowledgeGraphs.delete(key)
    }
  }
  // If still over limit, remove oldest
  if (knowledgeGraphs.size > MAX_KNOWLEDGE_GRAPHS) {
    const remaining = Array.from(knowledgeGraphs.entries()).sort((a, b) => {
      let aLatest = 0, bLatest = 0
      for (const n of a[1].nodes.values()) if (n.lastSeen > aLatest) aLatest = n.lastSeen
      for (const n of b[1].nodes.values()) if (n.lastSeen > bLatest) bLatest = n.lastSeen
      return aLatest - bLatest
    })
    while (remaining.length > MAX_KNOWLEDGE_GRAPHS) {
      const [key] = remaining.shift()!
      knowledgeGraphs.delete(key)
    }
  }
}

export function getKnowledgeGraph(sessionId: string) {
  evictOldKnowledgeGraphs()
  let g = knowledgeGraphs.get(sessionId)
  if (!g) {
    g = { nodes: new Map(), edges: [] }
    knowledgeGraphs.set(sessionId, g)
  }
  return g
}

export function recordKnowledge(
  sessionId: string,
  entities: Array<{ label: string; type: KnowledgeNode['type'] }>,
  relations?: Array<{ source: string; target: string; relation: string }>,
) {
  const g = getKnowledgeGraph(sessionId)
  const now = Date.now()
  for (const e of entities) {
    const existing = g.nodes.get(e.label)
    if (existing) {
      existing.mentions += 1
      existing.lastSeen = now
    } else {
      g.nodes.set(e.label, { id: e.label, label: e.label, type: e.type, mentions: 1, firstSeen: now, lastSeen: now })
    }
  }
  if (relations) {
    for (const r of relations) {
      g.edges.push({ source: r.source, target: r.target, relation: r.relation, weight: 1 })
    }
  }
}

export function queryKnowledge(sessionId: string, query: string): KnowledgeNode[] {
  const g = knowledgeGraphs.get(sessionId)
  if (!g) return []
  const q = query.toLowerCase()
  return Array.from(g.nodes.values())
    .filter(n => n.label.toLowerCase().includes(q) || n.type.includes(q))
    .sort((a, b) => b.mentions - a.mentions)
}
