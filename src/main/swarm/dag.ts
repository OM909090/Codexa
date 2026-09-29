/**
 * Dependency-DAG primitives for swarm scheduling. Pure functions over anything
 * carrying an `id` and optional `dependsOn` — no swarm types imported, so this
 * stays trivially testable.
 *
 * The scheduler FAILS CLOSED on structural errors (unknown ids, cycles) and
 * never runs a node whose upstream failed. Running a dependent on a failed
 * upstream is the precise corruption `dependsOn` exists to prevent: the
 * dependent would inherit a summary describing work that did not happen and
 * build on it.
 */

/** Minimum shape the scheduler needs. */
export interface DagNode {
  id: string
  dependsOn?: string[]
}

/** Terminal status of a settled node, as the scheduler sees it. */
export type DagOutcome = 'done' | 'failed'

/** Readiness of a node given the settled state of what it depends on. */
export type DagState = 'ready' | 'waiting' | 'blocked'

/** Declared dependencies that actually exist in the batch (self-edges dropped). */
function realDeps(node: DagNode, byId: Map<string, DagNode>): string[] {
  return (node.dependsOn ?? []).filter((d) => d !== node.id && byId.has(d))
}

/**
 * Classify a node:
 *   - `blocked` — a dependency FAILED (fail closed; the node must be skipped).
 *   - `ready`   — every dependency is `done`.
 *   - `waiting` — at least one dependency has not settled.
 */
export function dagState(
  node: DagNode,
  byId: Map<string, DagNode>,
  outcomeOf: (id: string) => DagOutcome | undefined
): DagState {
  const deps = realDeps(node, byId)
  if (deps.some((d) => outcomeOf(d) === 'failed')) return 'blocked'
  return deps.every((d) => outcomeOf(d) === 'done') ? 'ready' : 'waiting'
}

/** The first FAILED dependency of a node, or undefined. */
export function failedDependency(
  node: DagNode,
  byId: Map<string, DagNode>,
  outcomeOf: (id: string) => DagOutcome | undefined
): string | undefined {
  return realDeps(node, byId).find((d) => outcomeOf(d) === 'failed')
}

/** Dependency ids a node declares that match no node in the batch (a typo). */
export function unknownDeps(node: DagNode, byId: Map<string, DagNode>): string[] {
  return (node.dependsOn ?? []).filter((d) => d !== node.id && !byId.has(d))
}

/**
 * Every node id participating in a `dependsOn` cycle, via three-colour DFS. A
 * back edge to a grey (on-path) ancestor closes a cycle, and every node from
 * that ancestor to the current one is a member. Self-edges and unknown ids are
 * not cycle edges — they are reported separately by {@link unknownDeps}.
 *
 * Returns ids in declaration order, without duplicates.
 */
export function findCycles(nodes: readonly DagNode[], byId: Map<string, DagNode>): string[] {
  const WHITE = 0
  const GREY = 1
  const BLACK = 2
  const colour = new Map<string, number>()
  const path: string[] = []
  const onCycle = new Set<string>()

  const visit = (id: string): void => {
    colour.set(id, GREY)
    path.push(id)
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (dep === id || !byId.has(dep)) continue
      const c = colour.get(dep) ?? WHITE
      if (c === GREY) {
        const from = path.indexOf(dep)
        if (from >= 0) {
          for (const member of path.slice(from)) onCycle.add(member)
        }
      } else if (c === WHITE) {
        visit(dep)
      }
    }
    path.pop()
    colour.set(id, BLACK)
  }

  for (const node of nodes) if ((colour.get(node.id) ?? WHITE) === WHITE) visit(node.id)
  return nodes.map((n) => n.id).filter((id) => onCycle.has(id))
}

/**
 * Assign unique ids to a batch of specs, preserving caller-supplied ones so
 * `dependsOn` still resolves. A duplicate gets a numeric suffix rather than
 * silently overwriting its twin.
 *
 * `reserved` holds ids that are already taken elsewhere (the agents a previous
 * dispatch left in the run). Without it the generated ids restart at `<prefix>1`
 * on every call and collide with live agents.
 */
export function assignIds<T extends { id?: string }>(
  specs: readonly T[],
  prefix = 'a',
  reserved: ReadonlySet<string> = new Set<string>()
): Array<T & { id: string }> {
  const used = new Set<string>(reserved)
  return specs.map((spec, i) => {
    const base = (spec.id ?? '').trim() || `${prefix}${i + 1}`
    let id = base
    let n = 2
    while (used.has(id)) id = `${base}_${n++}`
    used.add(id)
    return { ...spec, id }
  })
}
