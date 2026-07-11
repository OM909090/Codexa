import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  OrchState,
  OrchEvent,
  OrchSlice,
  OrchFinding,
  OrchStartOptions
} from '@shared/orchestration'
import { codexa, hasBridge } from '../lib/api'

const EMPTY: OrchState = { run: null, slices: [], findings: [], edges: [], locks: [], log: [] }

/**
 * Subscribes to the live `orchestration:event` stream and folds it into a
 * single OrchState the Swarm view renders. Seeds from the persisted snapshot on
 * mount so a reopened view shows the last run immediately, then stays live.
 */
export function useOrchestration() {
  const [state, setState] = useState<OrchState>(EMPTY)
  const [busy, setBusy] = useState(false)
  // Keep the latest state in a ref so the event reducer never goes stale
  // without forcing the subscription effect to re-run on every update.
  const ref = useRef<OrchState>(EMPTY)
  ref.current = state
  // The live-event subscription (below) is set up synchronously on mount, but
  // the durable-snapshot seed is fetched over IPC and resolves later. Any
  // event that arrives in that window must not be dropped: applying it
  // straight to `ref.current` (still EMPTY) then letting the seed's `commit`
  // unconditionally overwrite it would silently lose that update — exactly
  // the kind of gap that produces a stuck spinner or a missed completion.
  // Buffer events until seeded, then replay them on top of the snapshot.
  const seededRef = useRef(false)
  const bufferRef = useRef<OrchEvent[]>([])

  const commit = useCallback((next: OrchState) => {
    ref.current = next
    setState(next)
  }, [])

  // Seed from the durable snapshot once, then replay any events that were
  // buffered while the fetch was in flight.
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const applySeed = (s: OrchState | null): void => {
      if (!alive) return
      let next = s ?? EMPTY
      for (const e of bufferRef.current) next = reduce(next, e)
      bufferRef.current = []
      seededRef.current = true
      commit(next)
      setBusy(Boolean(next.run && isActive(next.run.phase)))
    }
    // If the seed IPC rejects, still flush the buffer and go live — otherwise
    // `seededRef` never flips, every live event is buffered forever, and the
    // Swarm view stays permanently stuck (with an unbounded buffer leak).
    void codexa.getOrchestrationState().then(applySeed, () => applySeed(null))
    return () => {
      alive = false
    }
  }, [commit])

  // Live stream.
  useEffect(() => {
    if (!hasBridge) return
    return codexa.onOrchestrationEvent((e: OrchEvent) => {
      if (!seededRef.current) {
        bufferRef.current.push(e)
        return
      }
      commit(reduce(ref.current, e))
      if (e.type === 'done') setBusy(false)
      else if (e.type === 'run') setBusy(isActive(e.run.phase))
      else if (e.type === 'phase') setBusy(isActive(e.phase))
    })
  }, [commit])

  const start = useCallback(async (goal: string, opts?: OrchStartOptions) => {
    if (!hasBridge) return
    // Reset to a clean slate so the previous run's slices/findings don't linger.
    commit(EMPTY)
    setBusy(true)
    try {
      await codexa.startOrchestration(goal, opts)
    } catch {
      setBusy(false)
    }
  }, [commit])

  const cancel = useCallback(() => {
    if (hasBridge) void codexa.cancelOrchestration()
  }, [])

  const clear = useCallback(() => {
    if (!hasBridge) return
    void codexa.clearOrchestration()
    commit(EMPTY)
    setBusy(false)
  }, [commit])

  return { state, busy, start, cancel, clear }
}

function isActive(phase: string): boolean {
  return phase !== 'done' && phase !== 'error' && phase !== 'cancelled' && phase !== 'idle'
}

/** Fold one streamed event into the current state (immutably). */
function reduce(prev: OrchState, e: OrchEvent): OrchState {
  switch (e.type) {
    case 'run':
      return { ...prev, run: e.run }
    case 'phase':
      return prev.run ? { ...prev, run: { ...prev.run, phase: e.phase } } : prev
    case 'slice':
      return { ...prev, slices: upsert(prev.slices, e.slice, (s) => s.id) }
    case 'finding':
      return { ...prev, findings: upsert(prev.findings, e.finding, (f) => f.id) }
    case 'edge': {
      const key = `${e.edge.src}>${e.edge.dst}`
      const exists = prev.edges.some((x) => `${x.src}>${x.dst}` === key)
      return exists ? prev : { ...prev, edges: [...prev.edges, e.edge] }
    }
    case 'lock': {
      const exists = prev.locks.some((l) => l.file === e.lock.file)
      return exists ? prev : { ...prev, locks: [...prev.locks, e.lock] }
    }
    case 'unlock':
      return { ...prev, locks: prev.locks.filter((l) => l.file !== e.file) }
    case 'log':
      return { ...prev, log: [...prev.log, e.entry].slice(-200) }
    case 'done':
      return prev.run
        ? { ...prev, locks: [], run: { ...prev.run, phase: e.phase, report: e.report ?? prev.run.report } }
        : prev
    default:
      return prev
  }
}

function upsert<T extends OrchSlice | OrchFinding>(list: T[], item: T, keyOf: (x: T) => string): T[] {
  const key = keyOf(item)
  const idx = list.findIndex((x) => keyOf(x) === key)
  if (idx === -1) return [...list, item]
  const next = list.slice()
  next[idx] = item
  return next
}
