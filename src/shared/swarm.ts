/**
 * The Swarm contract — shared between the main-process SwarmService and the
 * Code workspace's Swarm panel.
 *
 * SCOPE: the swarm exists ONLY for the Code workspace. Its root is whatever
 * directory the Code workspace currently has open, so every agent it launches
 * reads and writes inside that project and nothing else. There is exactly one
 * live swarm at a time.
 *
 * The design answers one problem: work a codebase too large to fit in a single
 * context window without any agent losing the thread. It does that with three
 * mechanisms, all represented here:
 *
 *   1. A deterministic REPO MAP (never the whole tree in a prompt). Each agent
 *      is given one SCOPE — a subtree — plus that subtree's file list.
 *   2. A shared PROGRESS DOCUMENT every agent reads and writes. It is
 *      revision-numbered, so each agent carries a cursor and is handed exactly
 *      the entries it has not seen yet at its next step boundary. That is the
 *      awareness channel: agents learn what changed without re-reading files.
 *   3. Explicit CAPABILITIES per agent, resolved to a concrete tool allowlist.
 *      An agent that should only read cannot write, and the runtime — not the
 *      prompt — enforces it.
 *
 * Every state transition is emitted as a {@link SwarmEvent}, and every
 * orchestrator↔agent or agent↔agent exchange is a {@link SwarmMessage}, which is
 * what the panel animates along the chain.
 */

/** Lifecycle of the whole swarm. */
export type SwarmStatus = 'idle' | 'mapping' | 'running' | 'done' | 'failed' | 'cancelled'

/**
 * Lifecycle of one agent.
 *  - `queued`   — accepted, waiting on a dependency or a concurrency slot.
 *  - `running`  — its loop is executing.
 *  - `blocked`  — hit an error and is waiting for guidance (or a timeout).
 *  - `done`     — finished and reported.
 *  - `failed`   — could not finish (error, step ceiling, cancelled upstream).
 *  - `skipped`  — a dependency failed, so it was never run.
 */
export type SwarmAgentStatus = 'queued' | 'running' | 'blocked' | 'done' | 'failed' | 'skipped'

/** An agent's terminal states — nothing further will happen to it. */
export const SWARM_SETTLED: readonly SwarmAgentStatus[] = ['done', 'failed', 'skipped']

export function isSettled(status: SwarmAgentStatus): boolean {
  return SWARM_SETTLED.includes(status)
}

/**
 * A capability grant. This is the ONLY dial for tool isolation: the runtime
 * resolves each grant to a fixed set of tool names and offers an agent nothing
 * outside its union. Deliberately coarse — a small, auditable vocabulary beats a
 * per-tool allowlist the orchestrator would get wrong.
 *
 *  - `read`      — read files, list directories, read documents.
 *  - `search`    — grep/glob the codebase.
 *  - `write`     — create and edit files inside its scope.
 *  - `shell`     — run project commands (build/test/lint).
 *  - `web`       — web search + page extraction.
 *  - `browser`   — its OWN embedded browser view (isolated per agent).
 *  - `docs`      — render live documents/diagrams into its own render area.
 *  - `knowledge` — query the knowledge graph.
 */
export type SwarmCapability = 'read' | 'search' | 'write' | 'shell' | 'web' | 'browser' | 'docs' | 'knowledge'

export const SWARM_CAPABILITIES: readonly SwarmCapability[] = [
  'read',
  'search',
  'write',
  'shell',
  'web',
  'browser',
  'docs',
  'knowledge'
]

export function isSwarmCapability(v: unknown): v is SwarmCapability {
  return typeof v === 'string' && (SWARM_CAPABILITIES as readonly string[]).includes(v)
}

/** Reserved author id for the orchestrator in messages and document entries. */
export const ORCHESTRATOR_ID = 'orchestrator'

/** What the orchestrator asks for when it launches an agent. */
export interface SwarmAgentSpec {
  /** Stable id used to declare dependencies. Assigned when omitted. */
  id?: string
  /** Short role label shown on the node, e.g. "Auth reader". */
  role: string
  /** The concrete, self-contained objective. */
  task: string
  /**
   * Directory the agent works in, RELATIVE to the swarm root ('.' = the whole
   * project). This is the context boundary: the agent is given this subtree's
   * file map and its file tools are checked against it.
   */
  scope?: string
  /** Ids of agents that must finish before this one starts (a DAG edge). */
  dependsOn?: string[]
  /** Capability grants. Defaults to `['read', 'search']` — read-only. */
  capabilities?: SwarmCapability[]
}

/** A live agent in the swarm. */
export interface SwarmAgent {
  id: string
  runId: string
  role: string
  task: string
  /** Directory relative to the swarm root ('.' = project root). */
  scope: string
  /**
   * This agent's OWN nested chat session (`SessionEntry.parentSessionId` points
   * at the master session that launched it).
   *
   * The agent is a first-class session, not an anonymous worker: it can be
   * navigated into, its transcript survives a restart, and the owner can send it
   * a message. Absent only for an agent restored from a database written before
   * subagent sessions existed.
   */
  sessionId?: string
  status: SwarmAgentStatus
  dependsOn: string[]
  capabilities: SwarmCapability[]
  /** The resolved tool allowlist — exactly what this agent may call. */
  tools: string[]
  /** One line on what it is doing right now. */
  activity: string
  /** Tool currently executing, when any. */
  currentTool?: string
  /** Completed loop steps. */
  steps: number
  tokensIn: number
  tokensOut: number
  costUsd: number
  /** Files it actually read (paths relative to the swarm root). */
  filesRead: string[]
  /** Files it actually wrote (paths relative to the swarm root). */
  filesWritten: string[]
  /** Progress-document revision this agent has been made aware of. */
  docCursor: number
  /** Entries it has written to the shared document. */
  docWrites: number
  /** Current URL in its OWN isolated browser view, when it opened one. */
  browserUrl?: string
  /** Live documents it rendered into its own render area. */
  docs: SwarmAgentDoc[]
  /** Faithful final summary (set on `done`). */
  summary?: string
  error?: string
  startedAt?: number
  endedAt?: number
}

/** A document/diagram an agent rendered into its own render area. */
export interface SwarmAgentDoc {
  id: string
  kind: 'markdown' | 'html' | 'svg' | 'mermaid' | 'code'
  title: string
  content: string
  done: boolean
  at: number
}

/** Sections of the shared progress document. Free-form keys are allowed. */
export type SwarmDocSection = 'plan' | 'progress' | 'decision' | 'finding' | 'handoff' | 'blocker'

export const SWARM_DOC_SECTIONS: readonly SwarmDocSection[] = [
  'plan',
  'progress',
  'decision',
  'finding',
  'handoff',
  'blocker'
]

export function isDocSection(v: unknown): v is SwarmDocSection {
  return typeof v === 'string' && (SWARM_DOC_SECTIONS as readonly string[]).includes(v)
}

/**
 * One append-only entry in the shared progress document.
 *
 * Append-only on purpose: a mutable document between concurrent writers is a
 * lost-update bug waiting to happen, and the history IS the progress record.
 * `rev` is the swarm-wide monotonic revision at write time — an agent's
 * `docCursor` is compared against it to decide what that agent has not yet seen.
 */
export interface SwarmDocEntry {
  id: string
  runId: string
  section: string
  /** {@link ORCHESTRATOR_ID} or an agent id. */
  author: string
  title: string
  body: string
  /** Files this entry is about, relative to the swarm root. */
  refs: string[]
  rev: number
  at: number
}

/** Why one participant spoke to another. Drives the chain animation's colour. */
export type SwarmMessageKind =
  | 'dispatch' // orchestrator → agent: here is your task
  | 'progress' // agent → orchestrator: status
  | 'doc' // agent → all: I wrote to the shared document
  | 'handoff' // agent → agent: your turn, here is what I produced
  | 'result' // agent → orchestrator: final summary
  | 'steer' // human/orchestrator → agent: mid-flight correction
  | 'blocked' // agent → orchestrator: I need help

/** A directed exchange between two swarm participants. */
export interface SwarmMessage {
  id: string
  runId: string
  /** {@link ORCHESTRATOR_ID} or an agent id. */
  from: string
  /** {@link ORCHESTRATOR_ID}, an agent id, or 'all' for a broadcast. */
  to: string
  kind: SwarmMessageKind
  text: string
  at: number
}

/**
 * A link from a swarm participant into the knowledge graph. Only nodes that
 * ALREADY exist in the graph are linked — the swarm never invents a node to
 * make the picture look connected.
 */
export interface SwarmKgLink {
  runId: string
  /** Agent id or {@link ORCHESTRATOR_ID}. */
  agentId: string
  /** Knowledge-graph node id. */
  nodeId: string
  /** Node type + name, denormalized so the panel needs no second lookup. */
  nodeType: string
  nodeName: string
  /** How the agent touched it. */
  rel: 'read' | 'wrote' | 'recalled'
  at: number
}

/** One slice of the deterministic repo map: a directory sized for one agent. */
export interface SwarmScope {
  /** Directory relative to the swarm root. */
  path: string
  fileCount: number
  loc: number
  /** How many other scopes import from this one (higher = map it first). */
  fanIn: number
}

/** Aggregate live numbers for the panel's metric strip. */
export interface SwarmMetrics
  extends Record<'agents' | 'running' | 'queued' | 'blocked' | 'done' | 'failed', number> {
  tokensIn: number
  tokensOut: number
  costUsd: number
  /** Shared-document revision — how much coordination has happened. */
  docRev: number
  messages: number
  filesRead: number
  filesWritten: number
  /** Wall-clock ms since the run started (0 when idle). */
  elapsedMs: number
}

export function emptyMetrics(): SwarmMetrics {
  return {
    agents: 0,
    running: 0,
    queued: 0,
    blocked: 0,
    done: 0,
    failed: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    docRev: 0,
    messages: 0,
    filesRead: 0,
    filesWritten: 0,
    elapsedMs: 0
  }
}

/** The swarm run header. */
export interface SwarmRun {
  id: string
  /** Absolute directory the swarm operates on — the Code workspace's project. */
  root: string
  goal: string
  status: SwarmStatus
  /** Chat task id that owns this run, so the panel can bind to the transcript. */
  taskId: string
  /** Deterministic repo-map totals (0 until mapped). */
  fileCount: number
  loc: number
  createdAt: number
  updatedAt: number
}

/** Full renderer-facing snapshot. Seeds the panel before it goes live. */
export interface SwarmState {
  run: SwarmRun | null
  agents: SwarmAgent[]
  doc: SwarmDocEntry[]
  messages: SwarmMessage[]
  links: SwarmKgLink[]
  scopes: SwarmScope[]
  log: SwarmLogEntry[]
  metrics: SwarmMetrics
}

export function emptySwarmState(): SwarmState {
  return {
    run: null,
    agents: [],
    doc: [],
    messages: [],
    links: [],
    scopes: [],
    log: [],
    metrics: emptyMetrics()
  }
}

/** One line of the run log (what the swarm itself did, not an agent). */
export interface SwarmLogEntry {
  at: number
  level: 'info' | 'success' | 'warn' | 'error'
  text: string
}

/** Streaming updates. Reduced by the panel into {@link SwarmState}. */
export type SwarmEvent =
  | { type: 'run'; run: SwarmRun }
  | { type: 'agent'; agent: SwarmAgent }
  | { type: 'message'; message: SwarmMessage }
  | { type: 'doc'; entry: SwarmDocEntry }
  | { type: 'link'; link: SwarmKgLink }
  | { type: 'scopes'; scopes: SwarmScope[] }
  | { type: 'metrics'; metrics: SwarmMetrics }
  | { type: 'log'; entry: SwarmLogEntry }
  | { type: 'trace'; agentId: string; entry: SwarmTraceEntry }
  /**
   * A streaming delta for ONE document in an agent's render area.
   *
   * Separate from `agent` on purpose: a live document arrives as hundreds of
   * chunks, and re-sending the whole agent (with the full text of every one of
   * its documents) per chunk pushed megabytes through the IPC fanout for a
   * 40 KB artifact. `open` carries the metadata, `text` appends, `done` seals.
   */
  | {
      type: 'agentDoc'
      agentId: string
      docId: string
      /** Present only on the first event for this document. */
      open?: { kind: SwarmAgentDoc['kind']; title: string; at: number }
      /** Text to APPEND to the document's current content. */
      text?: string
      done?: boolean
    }
  | { type: 'cleared' }

/** One line in an agent's own transcript (its private chat panel). */
export interface SwarmTraceEntry {
  id: string
  at: number
  kind: 'thought' | 'text' | 'tool' | 'result' | 'notice' | 'awareness'
  text: string
  /** Set for `tool`/`result` rows. */
  tool?: string
  isError?: boolean
}

/** Options for launching a swarm from the panel. */
export interface SwarmStartOptions {
  /**
   * Let agents EDIT files. Off by default: a swarm that can rewrite a codebase
   * is the highest-blast-radius thing in the app, so it is an explicit opt-in
   * rather than a default that has to be remembered.
   */
  allowWrite?: boolean
  /** Let agents run the project's own build/test commands. */
  allowShell?: boolean
  /** Max agents in flight at once. Clamped to 1..8 by the service. */
  maxParallel?: number
}

/** A human's guidance for one agent (unblock, or steer mid-flight). */
export interface SwarmSteerInput {
  agentId: string
  text: string
}
