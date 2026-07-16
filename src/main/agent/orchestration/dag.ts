import type { SubAgentSpec } from '../../contracts'

/** A subagent spec with a guaranteed id (assigned when a batch is scheduled). */
export type SubAgentNode = SubAgentSpec & { id: string }

/** Terminal status of a settled subagent. */
export type SettledStatus = 'completed' | 'failed'

/** Readiness of a node given the settled status of the nodes it depends on. */
export type DepState = 'ready' | 'waiting' | 'blocked'

/**
 * Classify a node against its declared dependencies. This is the validation
 * checkpoint between dependent subagents (multi-agent-patterns): a dependent is
 * NEVER run on a failed upstream, so one worker's failure cannot silently
 * propagate into another's context.
 *
 *  - `blocked` — a declared dependency FAILED (fail-closed).
 *  - `ready`   — every declared dependency COMPLETED.
 *  - `waiting` — at least one dependency has not settled yet.
 *
 * Self-edges and unknown ids are ignored here; they are validated up front by
 * {@link validateDeps} / {@link findDependencyCycles}.
 */
export function depState(
  node: SubAgentNode,
  byId: Map<string, SubAgentNode>,
  statusOf: (id: string) => SettledStatus | undefined
): DepState {
  const deps = (node.dependsOn ?? []).filter((d) => d !== node.id && byId.has(d))
  if (deps.some((d) => statusOf(d) === 'failed')) return 'blocked'
  return deps.every((d) => statusOf(d) === 'completed') ? 'ready' : 'waiting'
}

/** The id of the first FAILED dependency of a node, or undefined. */
export function failedDependency(
  node: SubAgentNode,
  byId: Map<string, SubAgentNode>,
  statusOf: (id: string) => SettledStatus | undefined
): string | undefined {
  return (node.dependsOn ?? []).find((d) => d !== node.id && byId.has(d) && statusOf(d) === 'failed')
}

/** Dependency ids a node declares that don't match any spawned node (caller typo). */
export function unknownDeps(node: SubAgentNode, byId: Map<string, SubAgentNode>): string[] {
  return (node.dependsOn ?? []).filter((d) => d !== node.id && !byId.has(d))
}

/**
 * Every node id that participates in a `dependsOn` cycle, found via three-color
 * (white/gray/black) DFS. A back edge to a gray (on-path) ancestor closes a
 * cycle; every node on the path from that ancestor to the current node is a
 * member. Self-edges and unknown ids are not cycle edges (handled elsewhere).
 * Pure; returns ids in declaration order without duplicates.
 */
export function findDependencyCycles(nodes: SubAgentNode[], byId: Map<string, SubAgentNode>): string[] {
  const WHITE = 0
  const GRAY = 1
  const BLACK = 2
  const color = new Map<string, number>()
  const stack: string[] = []
  const onCycle = new Set<string>()

  const visit = (id: string): void => {
    color.set(id, GRAY)
    stack.push(id)
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (dep === id || !byId.has(dep)) continue
      const c = color.get(dep) ?? WHITE
      if (c === GRAY) {
        const from = stack.indexOf(dep)
        if (from >= 0) for (let i = from; i < stack.length; i++) onCycle.add(stack[i]!)
      } else if (c === WHITE) {
        visit(dep)
      }
    }
    stack.pop()
    color.set(id, BLACK)
  }

  for (const node of nodes) if ((color.get(node.id) ?? WHITE) === WHITE) visit(node.id)
  return nodes.map((n) => n.id).filter((id) => onCycle.has(id))
}
