/**
 * Commit-graph lane layout — pure, shared by the renderer (drawing) and the
 * tests (correctness). No git parsing happens here: the input is the commit
 * list the main process returned, newest first (`git log --date-order`, which
 * guarantees every child is listed before its parents).
 *
 * The output is PER ROW, which is what makes the graph virtualizable: a row can
 * draw itself from its own record without knowing about any other row.
 *
 *   through   lanes with a straight line crossing the whole row
 *   incoming  lanes whose line arrives at the TOP edge and ends in this row's node
 *             (the node's children; several = branches converging here)
 *   outgoing  lanes the node connects to at the BOTTOM edge (its parents)
 *
 * Lanes are reused once free (lowest free index first) and trailing free lanes
 * are trimmed after every row, so a long history stays as narrow as its widest
 * moment rather than growing without bound.
 */

export interface GraphInputCommit {
  sha: string
  parents: string[]
}

export interface GraphRow {
  sha: string
  /** Lane of this commit's node. */
  lane: number
  through: number[]
  incoming: number[]
  outgoing: number[]
  /** Lanes this row needs (max index + 1). */
  width: number
  isMerge: boolean
  /** True when the row starts a new line (no child above it in the loaded set). */
  isTip: boolean
}

export interface GraphLayout {
  rows: GraphRow[]
  /** Widest row in lanes. */
  laneCount: number
}

export interface GraphLayoutOptions {
  /**
   * Ignore parents that are not in the commit set. Used for FILTERED results
   * (a message search returns commits whose parents are not in the result),
   * where an open lane per missing parent would make the graph unreadably wide.
   */
  knownParentsOnly?: boolean
}

export function layoutGraph(commits: readonly GraphInputCommit[], opts: GraphLayoutOptions = {}): GraphLayout {
  const known = opts.knownParentsOnly ? new Set(commits.map((c) => c.sha)) : null
  // lanes[i] = the sha lane i is waiting to reach next (null = free).
  const lanes: Array<string | null> = []
  const rows: GraphRow[] = []
  let laneCount = 1

  const firstFree = (): number => {
    const i = lanes.indexOf(null)
    if (i >= 0) return i
    lanes.push(null)
    return lanes.length - 1
  }

  for (const c of commits) {
    const before = lanes.slice()
    const incoming: number[] = []
    for (let i = 0; i < before.length; i++) if (before[i] === c.sha) incoming.push(i)

    let lane: number
    if (incoming.length > 0) {
      lane = incoming[0]!
      for (const i of incoming) lanes[i] = null
    } else {
      lane = firstFree()
    }

    const through: number[] = []
    for (let i = 0; i < before.length; i++) {
      const s = before[i]
      if (s !== null && s !== undefined && s !== c.sha) through.push(i)
    }

    const parents = known ? c.parents.filter((p) => known.has(p)) : c.parents
    const outgoing: number[] = []
    parents.forEach((p, idx) => {
      const existing = lanes.indexOf(p)
      if (existing >= 0) {
        // Another line already waits for this parent: join it instead of
        // opening a parallel lane for the same commit.
        if (!outgoing.includes(existing)) outgoing.push(existing)
        return
      }
      if (idx === 0 && lanes[lane] === null) {
        lanes[lane] = p
        outgoing.push(lane)
        return
      }
      const l = firstFree()
      lanes[l] = p
      outgoing.push(l)
    })

    let width = lane + 1
    for (const l of [...through, ...incoming, ...outgoing]) width = Math.max(width, l + 1)
    rows.push({
      sha: c.sha,
      lane,
      through,
      incoming,
      outgoing,
      width,
      isMerge: c.parents.length > 1,
      isTip: incoming.length === 0
    })
    laneCount = Math.max(laneCount, width)
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
  }
  return { rows, laneCount }
}

/** Twelve distinguishable lane colours; lanes past twelve cycle. */
export const GRAPH_LANE_COLORS: readonly string[] = [
  '#7aa2f7', '#9ece6a', '#e0af68', '#bb9af7', '#f7768e', '#2ac3de',
  '#ff9e64', '#73daca', '#c0caf5', '#e5c07b', '#56b6c2', '#d19a66'
]

export function laneColor(lane: number): string {
  return GRAPH_LANE_COLORS[((lane % GRAPH_LANE_COLORS.length) + GRAPH_LANE_COLORS.length) % GRAPH_LANE_COLORS.length]!
}
