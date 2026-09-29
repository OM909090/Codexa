import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  emptySwarmState,
  type SwarmAgent,
  type SwarmAgentDoc,
  type SwarmDocEntry,
  type SwarmEvent,
  type SwarmMessage,
  type SwarmState,
  type SwarmTraceEntry
} from '@shared/swarm'
import { codexa, hasBridge } from '../lib/api'

/**
 * The Swarm panel's single source of truth.
 *
 * Seeds from the durable snapshot on mount, then folds the live `swarm:event`
 * stream into one {@link SwarmState}. Three things it deliberately gets right,
 * because the previous implementation got each of them wrong:
 *
 *   • Events that arrive while the seed IPC is still in flight are BUFFERED and
 *     replayed on top of the snapshot. Applying them to an empty state and then
 *     letting the seed overwrite it silently dropped updates — the failure that
 *     produced a permanently-stuck view.
 *
 *   • High-frequency updates (agent activity, trace lines, token usage) mutate a
 *     ref and flush on a fixed cadence, so a chatty run cannot cause a re-render
 *     per streamed token.
 *
 *   • Everything derived lives in `useMemo` over state, never read out of a ref
 *     during render. Reading a mutable ref inside `useMemo` produced counters
 *     that only updated when something *else* happened to change.
 */

/** Flush cadence for the mutable store → React state. */
const FLUSH_MS = 120
/** Retained trace lines per agent in the renderer. */
const MAX_TRACE = 300
/** Retained messages (the chain animation only ever needs the recent tail). */
const MAX_MESSAGES = 300
/** Retained knowledge-graph links (mirrors the service ceiling). */
const MAX_LINKS = 400
/** Live documents retained per agent's render area (mirrors the service). */
const MAX_AGENT_DOCS = 6

/** A message young enough to animate along its edge. */
export const MESSAGE_ANIMATION_MS = 2_600

export interface SwarmChainEdge {
  from: string
  to: string
  /** The most recent message on this edge, when there is one. */
  last?: SwarmMessage
  /** How many messages have crossed it. */
  count: number
}

export interface UseSwarm {
  state: SwarmState
  /** Per-agent transcripts, keyed by agent id. */
  traces: Record<string, SwarmTraceEntry[]>
  /** Directed edges between participants, derived from the message log. */
  chain: SwarmChainEdge[]
  /** Messages recent enough to animate right now. */
  live: SwarmMessage[]
  /** True while any agent is queued or running. */
  busy: boolean
  actions: {
    /** Ask the CODE agent to plan and dispatch a swarm for `goal`. */
    launch: (goal: string, opts?: { allowWrite?: boolean; allowShell?: boolean }) => Promise<void>
    map: () => Promise<void>
    steer: (agentId: string, text: string) => Promise<boolean>
    note: (input: { section: string; title: string; body: string; refs?: string[] }) => Promise<void>
    cancel: () => Promise<void>
    clear: () => Promise<void>
  }
}

interface Store {
  state: SwarmState
  traces: Map<string, SwarmTraceEntry[]>
  dirty: boolean
}

export function useSwarm(): UseSwarm {
  const store = useRef<Store>({ state: emptySwarmState(), traces: new Map(), dirty: true })
  const [state, setState] = useState<SwarmState>(emptySwarmState())
  const [traces, setTraces] = useState<Record<string, SwarmTraceEntry[]>>({})
  // Drives the chain animation: a monotonic tick so recent-message decay
  // re-renders on its own instead of only when a new event arrives.
  const [tick, setTick] = useState(0)
  const seeded = useRef(false)
  const buffer = useRef<SwarmEvent[]>([])

  // ── seed, then go live ─────────────────────────────────────────────────────
  useEffect(() => {
    if (!hasBridge) return
    let alive = true
    const applySeed = (snapshot: SwarmState | null): void => {
      if (!alive) return
      const s = store.current
      s.state = snapshot ?? emptySwarmState()
      for (const event of buffer.current) reduce(s, event)
      buffer.current = []
      seeded.current = true
      s.dirty = true
    }
    // A rejected seed still flushes the buffer and goes live. Leaving `seeded`
    // false forever would buffer every event indefinitely — a stuck panel and an
    // unbounded leak.
    void codexa.getSwarmState().then(applySeed, () => applySeed(null))
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onSwarmEvent((event) => {
      if (!seeded.current) {
        buffer.current.push(event)
        return
      }
      reduce(store.current, event)
    })
  }, [])

  // ── flush on a fixed cadence ───────────────────────────────────────────────
  useEffect(() => {
    // True while the previous flush ticked, so the tick that CLEARS the last
    // expired message still fires once after the animation window closes.
    let ticked = false
    const flush = (): void => {
      const s = store.current
      // Tick only while a message is still inside its animation window.
      // Unconditionally bumping this re-rendered the whole panel ~8×/second for
      // the lifetime of the workspace — the Code workspace stays mounted, so an
      // idle swarm burned frames forever.
      const now = Date.now()
      const animating = s.state.messages.some((m) => now - m.at < MESSAGE_ANIMATION_MS)
      if (animating || ticked) setTick((t) => t + 1)
      ticked = animating
      if (!s.dirty) return
      s.dirty = false
      setState({
        ...s.state,
        agents: s.state.agents.map((a) => ({ ...a })),
        doc: [...s.state.doc],
        messages: [...s.state.messages],
        links: [...s.state.links],
        scopes: [...s.state.scopes],
        log: [...s.state.log]
      })
      const next: Record<string, SwarmTraceEntry[]> = {}
      for (const [id, list] of s.traces) next[id] = [...list]
      setTraces(next)
    }
    const timer = setInterval(flush, FLUSH_MS)
    flush()
    return () => clearInterval(timer)
  }, [])

  // ── derived ───────────────────────────────────────────────────────────────
  const chain = useMemo<SwarmChainEdge[]>(() => {
    const byEdge = new Map<string, SwarmChainEdge>()
    for (const m of state.messages) {
      if (m.to === 'all') continue // a broadcast is not an edge
      const key = `${m.from}\u0000${m.to}`
      const cur = byEdge.get(key) ?? { from: m.from, to: m.to, count: 0 }
      cur.count += 1
      cur.last = m
      byEdge.set(key, cur)
    }
    return [...byEdge.values()]
  }, [state.messages])

  const live = useMemo<SwarmMessage[]>(() => {
    // `tick` is the dependency that makes this decay on its own.
    void tick
    const now = Date.now()
    return state.messages.filter((m) => now - m.at < MESSAGE_ANIMATION_MS)
  }, [state.messages, tick])

  const busy = useMemo(
    () => state.agents.some((a) => a.status === 'running' || a.status === 'queued'),
    [state.agents]
  )

  // ── actions ───────────────────────────────────────────────────────────────
  const launch = useCallback(async (goal: string, opts?: { allowWrite?: boolean; allowShell?: boolean }) => {
    const g = goal.trim()
    if (!hasBridge || !g) return
    // The swarm has no "start" IPC on purpose: the orchestrator is the real Code
    // agent, so launching means asking it to plan. It decides the scopes, the
    // agents, and the capability grants — which is what makes the graph reflect
    // actual decisions rather than a fixed pipeline.
    const permissions = [
      opts?.allowWrite ? 'They MAY edit files (grant `write` where needed).' : 'Keep every agent READ-ONLY.',
      opts?.allowShell ? 'They MAY run project commands (grant `shell` where needed).' : 'Do NOT grant `shell`.'
    ].join(' ')
    await codexa.sendTaskToWorkspace(
      'code',
      `Put a swarm on this project. Goal: ${g}\n\n` +
        `Call swarm_map first, then swarm_dispatch with 2-5 agents, each with one scope from the map and one ` +
        `concrete task. ${permissions} Report back what the swarm found.`
    )
  }, [])

  const actions = useMemo(
    () => ({
      launch,
      map: async (): Promise<void> => {
        if (!hasBridge) return
        await codexa.mapSwarmRepo()
      },
      steer: async (agentId: string, text: string): Promise<boolean> => {
        if (!hasBridge || !text.trim()) return false
        return codexa.steerSwarmAgent(agentId, text.trim())
      },
      note: async (input: { section: string; title: string; body: string; refs?: string[] }): Promise<void> => {
        if (!hasBridge || !input.title.trim() || !input.body.trim()) return
        await codexa.addSwarmNote(input)
      },
      cancel: async (): Promise<void> => {
        if (hasBridge) await codexa.cancelSwarm()
      },
      clear: async (): Promise<void> => {
        if (!hasBridge) return
        await codexa.clearSwarm()
        const s = store.current
        s.state = emptySwarmState()
        s.traces.clear()
        s.dirty = true
      }
    }),
    [launch]
  )

  return { state, traces, chain, live, busy, actions }
}

/** Fetch one agent's full transcript on demand (the panel's chat tab). */
export function useAgentTrace(agentId: string | null, liveTraces: Record<string, SwarmTraceEntry[]>): SwarmTraceEntry[] {
  const [seed, setSeed] = useState<SwarmTraceEntry[]>([])
  useEffect(() => {
    if (!hasBridge || !agentId) {
      setSeed([])
      return
    }
    let alive = true
    void codexa.getSwarmTrace(agentId).then(
      (rows) => {
        if (alive) setSeed(rows)
      },
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [agentId])

  return useMemo(() => {
    if (!agentId) return []
    const liveRows = liveTraces[agentId] ?? []
    // The live store is authoritative once it has anything; the seed only covers
    // lines that streamed before this panel mounted.
    if (liveRows.length === 0) return seed
    const seen = new Set(liveRows.map((r) => r.id))
    return [...seed.filter((r) => !seen.has(r.id)), ...liveRows]
  }, [agentId, liveTraces, seed])
}

// ── reducer ──────────────────────────────────────────────────────────────────
/** Fold one event into the mutable store. Marks it dirty for the next flush. */
function reduce(store: Store, event: SwarmEvent): void {
  const s = store.state
  switch (event.type) {
    case 'run':
      s.run = event.run
      break
    case 'agent': {
      const idx = s.agents.findIndex((a) => a.id === event.agent.id)
      if (idx === -1) s.agents.push(event.agent)
      else s.agents[idx] = event.agent
      break
    }
    case 'message':
      s.messages.push(event.message)
      if (s.messages.length > MAX_MESSAGES) s.messages.splice(0, s.messages.length - MAX_MESSAGES)
      break
    case 'doc':
      upsertDoc(s.doc, event.entry)
      break
    case 'link': {
      // Dedupe on agent + node + RELATION, matching the service. Keying on the
      // node alone dropped the `wrote` link when a `read` link for the same file
      // had already arrived.
      const { agentId, nodeId, rel } = event.link
      if (!s.links.some((l) => l.agentId === agentId && l.nodeId === nodeId && l.rel === rel)) {
        s.links.push(event.link)
        if (s.links.length > MAX_LINKS) s.links.splice(0, s.links.length - MAX_LINKS)
      }
      break
    }
    case 'scopes':
      s.scopes = event.scopes
      break
    case 'metrics':
      s.metrics = event.metrics
      break
    case 'log':
      s.log.push(event.entry)
      if (s.log.length > 200) s.log.splice(0, s.log.length - 200)
      break
    case 'trace': {
      const list = store.traces.get(event.agentId) ?? []
      list.push(event.entry)
      if (list.length > MAX_TRACE) list.splice(0, list.length - MAX_TRACE)
      store.traces.set(event.agentId, list)
      break
    }
    case 'agentDoc': {
      // Narrow per-document delta. The service no longer re-sends the whole agent
      // per streamed chunk, so the append happens here instead.
      const agent = s.agents.find((a) => a.id === event.agentId)
      if (!agent) break
      const existing = agent.docs.find((d) => d.id === event.docId)
      if (event.open) {
        const doc: SwarmAgentDoc = {
          id: event.docId,
          kind: event.open.kind,
          title: event.open.title,
          content: '',
          done: false,
          at: event.open.at
        }
        agent.docs = [...agent.docs.filter((d) => d.id !== event.docId), doc].slice(-MAX_AGENT_DOCS)
        break
      }
      if (!existing) break
      if (event.text) existing.content += event.text
      if (event.done) existing.done = true
      break
    }
    case 'cleared':
      store.state = emptySwarmState()
      store.traces.clear()
      break
    default:
      break
  }
  store.dirty = true
}

/** Insert a document entry in revision order (entries are append-only). */
function upsertDoc(doc: SwarmDocEntry[], entry: SwarmDocEntry): void {
  if (doc.some((e) => e.id === entry.id)) return
  doc.push(entry)
  doc.sort((a, b) => a.rev - b.rev)
}

/** Agents grouped by the orchestrator/parent they answer to, for the graph. */
export function groupByDependency(agents: readonly SwarmAgent[]): Map<string, SwarmAgent[]> {
  const roots = new Map<string, SwarmAgent[]>()
  for (const agent of agents) {
    const parent = agent.dependsOn.find((d) => agents.some((a) => a.id === d))
    const key = parent ?? 'orchestrator'
    const list = roots.get(key) ?? []
    list.push(agent)
    roots.set(key, list)
  }
  return roots
}
