import { useMemo } from 'react'
import { ORCHESTRATOR_ID, type SwarmAgent, type SwarmKgLink, type SwarmMessage } from '@shared/swarm'
import type { SwarmChainEdge } from '../../hooks/useSwarm'

/**
 * The swarm chain.
 *
 * One picture answering four questions at a glance: who is working, what depends
 * on what, who is talking to whom right now, and which parts of the knowledge
 * graph the swarm has actually touched.
 *
 * Layout is DERIVED, not decorative: agents sit in dependency layers (an agent
 * is always below everything it depends on), so the drawing is the real DAG
 * rather than an invented org chart. Edges come from two sources and are drawn
 * differently on purpose:
 *
 *   • DEPENDENCY edges — static structure, thin and dim.
 *   • MESSAGE edges — live coordination. A message travelling one right now
 *     animates a pulse along the path, so communication is visible as it
 *     happens instead of only in a log.
 *
 * Knowledge-graph links hang off the agent that touched them, which is what
 * connects the swarm to durable memory instead of leaving them as two unrelated
 * views.
 */

const VB_W = 1000
const VB_H = 620
const NODE_R = 26
const AGENT_R = 20
const LAYER_H = 132
const MIN_GAP = 132
const TOP = 62

interface Placed {
  id: string
  x: number
  y: number
  r: number
  kind: 'orchestrator' | 'agent'
  agent?: SwarmAgent
}

export function SwarmGraph({
  agents,
  chain,
  live,
  links,
  selectedId,
  onSelect
}: {
  agents: SwarmAgent[]
  chain: SwarmChainEdge[]
  live: SwarmMessage[]
  links: SwarmKgLink[]
  selectedId: string | null
  onSelect: (id: string) => void
}) {
  const { nodes, depEdges } = useMemo(() => layout(agents), [agents])
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const linksByAgent = useMemo(() => {
    const m = new Map<string, SwarmKgLink[]>()
    for (const l of links) {
      const list = m.get(l.agentId) ?? []
      if (list.length < 4) list.push(l)
      m.set(l.agentId, list)
    }
    return m
  }, [links])
  const liveEdges = useMemo(() => new Set(live.filter((m) => m.to !== 'all').map((m) => `${m.from}\u0000${m.to}`)), [live])

  if (agents.length === 0) {
    return (
      <div className="cdx-swarm__empty">
        <h3>No agents on this project yet</h3>
        <p>
          Give the swarm a goal above. The code agent maps the project into scopes, then puts one agent on each —
          every agent works its own subtree with its own tools and reports into a shared progress document.
        </p>
      </div>
    )
  }

  return (
    <svg className="cdx-swarm__svg" viewBox={`0 0 ${VB_W} ${VB_H}`} role="img" aria-label="Swarm agent chain">
      <defs>
        <marker id="cdx-swarm-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0,0 L8,4 L0,8 z" className="cdx-swarm__arrow" />
        </marker>
      </defs>

      {/* dependency structure */}
      <g>
        {depEdges.map((e) => {
          const a = byId.get(e.from)
          const b = byId.get(e.to)
          if (!a || !b) return null
          return <path key={`dep-${e.from}-${e.to}`} className="cdx-swarm__dep" d={curve(a, b)} />
        })}
      </g>

      {/* live coordination */}
      <g>
        {chain.map((edge) => {
          const a = byId.get(edge.from)
          const b = byId.get(edge.to)
          if (!a || !b) return null
          const key = `${edge.from}\u0000${edge.to}`
          const hot = liveEdges.has(key)
          const d = curve(a, b)
          return (
            <path
              key={`msg-${key}`}
              className={`cdx-swarm__link ${hot ? 'hot' : ''} kind-${edge.last?.kind ?? 'progress'}`}
              d={d}
              markerEnd="url(#cdx-swarm-arrow)"
            />
          )
        })}
      </g>

      {/* one pulse per in-flight message — keyed by id so each animates once */}
      <g>
        {live.map((m) => {
          const a = byId.get(m.from)
          const b = byId.get(m.to)
          if (!a || !b) return null
          return (
            <circle key={m.id} className={`cdx-swarm__pulse kind-${m.kind}`} r={4}>
              <animateMotion dur="1.1s" fill="freeze" repeatCount="1" path={curve(a, b)} />
            </circle>
          )
        })}
      </g>

      {/* knowledge-graph links */}
      <g>
        {[...linksByAgent.entries()].map(([agentId, agentLinks]) => {
          const node = byId.get(agentId)
          if (!node) return null
          return agentLinks.map((l, i) => {
            const lx = node.x + (i % 2 === 0 ? -1 : 1) * (46 + Math.floor(i / 2) * 8)
            const ly = node.y + 44 + Math.floor(i / 2) * 20
            return (
              <g key={`kg-${agentId}-${l.nodeId}`} className={`cdx-swarm__kg rel-${l.rel}`}>
                <line x1={node.x} y1={node.y + node.r} x2={lx} y2={ly - 5} />
                <circle cx={lx} cy={ly} r={3.5} />
                <text x={lx} y={ly + 13} textAnchor="middle">
                  {trim(l.nodeName, 14)}
                </text>
              </g>
            )
          })
        })}
      </g>

      {/* participants */}
      <g>
        {nodes.map((n) => {
          const status = n.agent?.status ?? 'running'
          const active = status === 'running'
          return (
            <g
              key={n.id}
              className={`cdx-swarm__node-g ${selectedId === n.id ? 'selected' : ''}`}
              transform={`translate(${n.x},${n.y})`}
              onClick={() => onSelect(n.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onSelect(n.id)
                }
              }}
            >
              {active && <circle className="cdx-swarm__halo" r={n.r + 8} />}
              <circle className={`cdx-swarm__node kind-${n.kind} status-${status}`} r={n.r} />
              {n.kind === 'orchestrator' ? (
                <text className="cdx-swarm__node-glyph" y={5} textAnchor="middle">
                  ◆
                </text>
              ) : (
                <text className="cdx-swarm__node-glyph small" y={4} textAnchor="middle">
                  {n.agent?.capabilities.includes('write') ? '✎' : '◦'}
                </text>
              )}
              <text className="cdx-swarm__node-label" y={n.r + 17} textAnchor="middle">
                {trim(n.kind === 'orchestrator' ? 'Orchestrator' : (n.agent?.role ?? n.id), 18)}
              </text>
              {n.agent && (
                <text className="cdx-swarm__node-sub" y={n.r + 31} textAnchor="middle">
                  {trim(n.agent.scope === '.' ? 'whole project' : n.agent.scope, 22)}
                </text>
              )}
            </g>
          )
        })}
      </g>
    </svg>
  )
}

// ── layout ───────────────────────────────────────────────────────────────────
/**
 * Place the orchestrator on top and every agent in the layer below the deepest
 * thing it depends on, so a dependency edge always points downward and the
 * picture cannot imply an order the scheduler will not honour.
 */
function layout(agents: SwarmAgent[]): { nodes: Placed[]; depEdges: Array<{ from: string; to: string }> } {
  const known = new Set(agents.map((a) => a.id))
  const depth = new Map<string, number>()

  const depthOf = (id: string, seen: Set<string>): number => {
    const cached = depth.get(id)
    if (cached !== undefined) return cached
    if (seen.has(id)) return 1 // a cycle cannot be laid out; the scheduler fails it anyway
    seen.add(id)
    const agent = agents.find((a) => a.id === id)
    const deps = (agent?.dependsOn ?? []).filter((d) => known.has(d) && d !== id)
    const value = deps.length === 0 ? 1 : 1 + Math.max(...deps.map((d) => depthOf(d, seen)))
    seen.delete(id)
    depth.set(id, value)
    return value
  }

  const layers = new Map<number, SwarmAgent[]>()
  for (const agent of agents) {
    const d = depthOf(agent.id, new Set())
    const list = layers.get(d) ?? []
    list.push(agent)
    layers.set(d, list)
  }

  const widest = Math.max(1, ...[...layers.values()].map((l) => l.length))
  const span = Math.max(MIN_GAP * widest, 320)
  const centre = VB_W / 2

  const nodes: Placed[] = [{ id: ORCHESTRATOR_ID, x: centre, y: TOP, r: NODE_R, kind: 'orchestrator' }]
  for (const [layerIndex, list] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    const y = TOP + layerIndex * LAYER_H
    const step = span / list.length
    list.forEach((agent, i) => {
      nodes.push({
        id: agent.id,
        x: centre - span / 2 + step * (i + 0.5),
        y,
        r: AGENT_R,
        kind: 'agent',
        agent
      })
    })
  }

  const depEdges: Array<{ from: string; to: string }> = []
  for (const agent of agents) {
    const deps = agent.dependsOn.filter((d) => known.has(d) && d !== agent.id)
    if (deps.length === 0) depEdges.push({ from: ORCHESTRATOR_ID, to: agent.id })
    else for (const d of deps) depEdges.push({ from: d, to: agent.id })
  }
  return { nodes, depEdges }
}

/**
 * A cubic between two placed nodes, clipped to their radii and oriented by their
 * relative position. Direction matters: an agent reporting UP to the orchestrator
 * must leave its top edge, and two peers on the same layer need a lateral arc —
 * a single downward curve for every case drew reply edges through their own nodes.
 */
function curve(a: Placed, b: Placed): string {
  const dy = b.y - a.y
  if (dy > 20) {
    const y1 = a.y + a.r
    const y2 = b.y - b.r - 4
    const mid = (y1 + y2) / 2
    return `M${a.x},${y1} C${a.x},${mid} ${b.x},${mid} ${b.x},${y2}`
  }
  if (dy < -20) {
    const y1 = a.y - a.r
    const y2 = b.y + b.r + 4
    const mid = (y1 + y2) / 2
    return `M${a.x},${y1} C${a.x},${mid} ${b.x},${mid} ${b.x},${y2}`
  }
  // Same layer: bow the path outward so it clears the nodes between them.
  const dir = b.x >= a.x ? 1 : -1
  const x1 = a.x + dir * a.r
  const x2 = b.x - dir * (b.r + 4)
  const lift = Math.min(70, Math.max(28, Math.abs(x2 - x1) * 0.28))
  const cy = a.y - lift
  return `M${x1},${a.y} C${x1},${cy} ${x2},${cy} ${x2},${b.y}`
}

function trim(s: string, max: number): string {
  const one = (s || '').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}
