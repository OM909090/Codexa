import { describe, expect, it } from 'vitest'
import { laneColor, layoutGraph } from '@shared/gitGraph'

const sha = (c: string) => c.repeat(40)

describe('layoutGraph', () => {
  it('keeps a linear history in one lane', () => {
    const { rows, laneCount } = layoutGraph([
      { sha: sha('3'), parents: [sha('2')] },
      { sha: sha('2'), parents: [sha('1')] },
      { sha: sha('1'), parents: [] }
    ])
    expect(laneCount).toBe(1)
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0])
    expect(rows[0]!.isTip).toBe(true)
    expect(rows[1]!.isTip).toBe(false)
    expect(rows[1]!.incoming).toEqual([0])
    expect(rows[2]!.outgoing).toEqual([])
  })

  it('opens a second lane for a branch and closes it at the merge', () => {
    // M merges B and F; both descend from A.
    const { rows, laneCount } = layoutGraph([
      { sha: sha('m'), parents: [sha('b'), sha('f')] },
      { sha: sha('b'), parents: [sha('a')] },
      { sha: sha('f'), parents: [sha('a')] },
      { sha: sha('a'), parents: [] }
    ])
    expect(laneCount).toBe(2)
    expect(rows[0]!.isMerge).toBe(true)
    expect(rows[0]!.outgoing).toEqual([0, 1])
    // F sits in the second lane, and its line joins A's existing lane.
    expect(rows[2]!.lane).toBe(1)
    expect(rows[2]!.incoming).toEqual([1])
    expect(rows[2]!.outgoing).toEqual([0])
    // B passes the feature lane through without touching it.
    expect(rows[1]!.through).toEqual([1])
    // A is the convergence point: both lines arrive there.
    expect(rows[3]!.incoming).toEqual([0])
  })

  it('ignores parents outside the loaded set when asked to (filtered results)', () => {
    const { rows } = layoutGraph([{ sha: sha('x'), parents: [sha('missing')] }], { knownParentsOnly: true })
    expect(rows[0]!.outgoing).toEqual([])
  })

  it('cycles colours past the palette', () => {
    expect(laneColor(0)).toBe(laneColor(12))
    expect(laneColor(1)).not.toBe(laneColor(0))
  })
})
