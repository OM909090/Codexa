import type { WorkspaceId } from './types'

/**
 * Multi-agent orchestration — the shared contract between the main-process
 * OrchestrationService and the renderer's Swarm view.
 *
 * The orchestrator runs a fixed wave pipeline over a large codebase without
 * ever holding the whole tree in one context: a deterministic Phase-0 scan
 * partitions the project into SLICES + a dependency graph, then optional
 * mapping/analysis waves (delegated to isolated subagents) enrich it. Every
 * durable fact lives in SQL; the renderer only ever sees these compact DTOs.
 */

/** The wave the run is currently executing (mirrors the design doc's phases). */
export type OrchPhase =
  | 'idle'
  | 'bootstrap'
  | 'mapping'
  | 'analysis'
  | 'fixing'
  | 'verifying'
  | 'report'
  | 'done'
  | 'error'
  | 'cancelled'

/** Human-ordered phases used to render the pipeline stepper. */
export const ORCH_PHASE_ORDER: readonly OrchPhase[] = [
  'bootstrap',
  'mapping',
  'analysis',
  'fixing',
  'verifying',
  'report'
]

export const ORCH_PHASE_LABEL: Record<OrchPhase, string> = {
  idle: 'Idle',
  bootstrap: 'Bootstrap',
  mapping: 'Mapping',
  analysis: 'Analysis',
  fixing: 'Fixing',
  verifying: 'Verifying',
  report: 'Report',
  done: 'Done',
  error: 'Error',
  cancelled: 'Cancelled'
}

export type SliceStatus =
  | 'pending'
  | 'mapping'
  | 'analyzing'
  | 'fixing'
  | 'verifying'
  | 'done'
  | 'blocked'

/**
 * A connected cluster of files sized to fit comfortably in one subagent
 * window. Partitioned along module/directory boundaries in Phase 0.
 */
export interface OrchSlice {
  id: string
  /** Display label (top-level module / directory name). */
  name: string
  /** Directory path relative to the project root. */
  path: string
  fileCount: number
  loc: number
  /** Fan-in: how many other slices depend on this one (drives scheduling). */
  fanIn: number
  status: SliceStatus
  /** One-line purpose written by the mapping wave (empty until mapped). */
  summary?: string
}

export type FindingSeverity = 'info' | 'low' | 'medium' | 'high' | 'regression'
export type FindingStatus = 'open' | 'fixing' | 'fixed' | 'verified' | 'wontfix' | 'blocked'

/** One issue discovered by the analysis wave (or Phase-0 heuristics). */
export interface OrchFinding {
  id: string
  sliceId: string
  severity: FindingSeverity
  category: string
  title: string
  file?: string
  line?: number
  status: FindingStatus
}

/** A directed dependency edge between two slices (the scheduling DAG). */
export interface OrchEdge {
  src: string
  dst: string
  /** How many file-level imports back this slice-level edge. */
  weight: number
}

/**
 * A write-lock on a file held by a fixer subagent. The scheduler guarantees no
 * two live fixers ever hold the same file, so parallel edits can't clobber each
 * other (design doc §6, rule 4).
 */
export interface OrchLock {
  file: string
  /** The finding id whose fixer holds the lock. */
  holder: string
  sliceId: string
  at: number
}

export type OrchLogLevel = 'info' | 'success' | 'warn' | 'error'

export interface OrchLogEntry {
  at: number
  phase: OrchPhase
  level: OrchLogLevel
  message: string
}

/** A single orchestration run over one project root. */
export interface OrchRun {
  id: string
  workspace: WorkspaceId
  root: string
  goal: string
  phase: OrchPhase
  totalFiles: number
  totalLoc: number
  sliceCount: number
  findingCount: number
  /** Final deliverable compiled in the report phase (empty until done). */
  report?: string
  createdAt: number
  updatedAt: number
}

/** The full renderer-facing snapshot of the active/last run. */
export interface OrchState {
  run: OrchRun | null
  slices: OrchSlice[]
  findings: OrchFinding[]
  edges: OrchEdge[]
  /** Files currently write-locked by an in-flight fixer (empty when idle). */
  locks: OrchLock[]
  log: OrchLogEntry[]
}

/** Options for kicking off a run. */
export interface OrchStartOptions {
  /**
   * Run the LLM mapping + analysis waves (delegated to isolated subagents)
   * after the deterministic bootstrap. When false, only the Phase-0 scan +
   * heuristic findings run — fast, free, and offline-safe.
   */
  deep?: boolean
  /**
   * Run the fixing + verifying waves after analysis. Fixers ACTUALLY EDIT code
   * (topologically scheduled, file-locked) and verifiers run tests, looping
   * back on regressions. Implies `deep`. Off by default — this mutates the
   * codebase, so it's opt-in.
   */
  fix?: boolean
  /**
   * After each fix, create an atomic git commit stamped with the finding id so
   * any single fix is independently revertable (design doc §6, rule 6). No-op
   * outside a git work tree. Implies `fix`.
   */
  commit?: boolean
}

/** Streaming updates emitted on the bus + forwarded to the renderer. */
export type OrchEvent =
  | { type: 'run'; run: OrchRun }
  | { type: 'phase'; runId: string; phase: OrchPhase; message?: string }
  | { type: 'slice'; runId: string; slice: OrchSlice }
  | { type: 'finding'; runId: string; finding: OrchFinding }
  | { type: 'edge'; runId: string; edge: OrchEdge }
  | { type: 'lock'; runId: string; lock: OrchLock }
  | { type: 'unlock'; runId: string; file: string }
  | { type: 'log'; runId: string; entry: OrchLogEntry }
  | { type: 'done'; runId: string; phase: 'done' | 'error' | 'cancelled'; report?: string }
