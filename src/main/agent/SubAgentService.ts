import type { AgentEvent, ChatMessage, SubAgentStatus, ToolResultPayload, WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import { redactSecretsInText } from '../security/EnvScrubber'
import { reportError } from '../core/ErrorReporter'
import type {
  ArtifactPersistence,
  IApprovalService,
  IEpisodeService,
  IEventBus,
  IIdentityService,
  IKnowledgeService,
  IMarketplaceService,
  IProviderService,
  IToolRegistry,
  ISubAgentService,
  ProviderCallOptions,
  SubAgentPersistence,
  SubAgentSpec,
  SubAgentRunResult,
  ToolResult
} from '../contracts'
import type { ToolDefinition } from './types'
import type { SubAgentModelContext } from './subAgentModelSelect'

/** Hooks the scheduler passes into a running subagent so a BLOCKED subagent
 *  (awaiting human guidance) frees its concurrency slot for peers instead of
 *  freezing the whole wave for up to the intervention timeout. */
interface RunHooks {
  onBlock?: () => void
  onUnblock?: () => void
}

/** Fingerprint-based loop guard for one subagent: trips when the same tool+args
 *  repeat consecutively, so a stuck subagent breaks out instead of burning all
 *  its steps. Mirrors the parent orchestrator's detector. */
class SubLoopDetector {
  private last = ''
  private streak = 0
  record(name: string, inputJson: string): boolean {
    const fp = `${name}:${inputJson}`
    if (fp === this.last) this.streak++
    else { this.last = fp; this.streak = 1 }
    return this.streak >= 3
  }
}

const log = createLogger('subagent')

/**
 * Lazy access to the shared memory ecosystem so a subagent draws on the SAME
 * durable context the parent does — owner identity, the cross-session knowledge
 * graph, and episodic/procedural recall — scoped to its task. Getters (not
 * instances) because these services are constructed after the SubAgentService.
 */
export interface SubAgentMemory {
  identity?: () => IIdentityService | null | undefined
  knowledge?: () => IKnowledgeService | null | undefined
  episodes?: () => IEpisodeService | null | undefined
  marketplace?: () => IMarketplaceService | null | undefined
}

/** Tool names a subagent must NOT see — spawning/orchestrating from a subagent
 *  would recurse (a swarm subagent launching another swarm). */
const SPAWN_TOOL_NAMES = new Set(['spawn_subagents', 'spawn_subagent', 'run_swarm'])
/** Bounded parallelism so a batch can't storm the provider or the machine. */
const MAX_PARALLEL = 4
/** Runaway safeguard per subagent (focused subtasks finish well under this). */
const MAX_SUB_STEPS = 60
/** Retries for a transient tool failure before handing the error to the model. */
const TOOL_RETRIES = 2
/** How long a blocked subagent waits for user guidance before giving up. */
const INTERVENTION_TIMEOUT_MS = 10 * 60_000
// NOTE: MAX_PARALLEL / MAX_SUB_STEPS / INTERVENTION_TIMEOUT_MS are the DEFAULTS;
// the effective values come from `limits.*` via the injected getter (§2.14).

interface DestructiveAware {
  isDestructive(name: string): boolean
  approvalReason?(name: string, input: Record<string, unknown>): string | undefined
}
function isDestructiveAware(reg: unknown): reg is DestructiveAware {
  return typeof reg === 'object' && reg !== null && typeof (reg as { isDestructive?: unknown }).isDestructive === 'function'
}

interface SubAgentResult {
  id: string
  subAgentId: string
  role: string
  title: string
  status: 'completed' | 'failed'
  summary: string
  filesTouched: string[]
  error?: string
}

/** A spec with a guaranteed id (assigned during scheduling). */
type SubAgentNode = SubAgentSpec & { id: string }

interface PendingCall { id: string; name: string; inputJson: string }

/**
 * Runs subagents for the parent orchestrator. Each subagent gets an ISOLATED
 * context (its own system prompt + task package — never the parent's history),
 * a RESTRICTED tool set (no spawning → no recursion), bounded-parallel
 * execution, and full error recovery:
 *   • transient tool errors are retried, then handed to the model to adapt to;
 *   • a provider/turn failure puts the subagent in a `blocked` state and waits
 *     for user guidance (or times out) instead of crashing the parent;
 *   • the user can also steer a running subagent at any step boundary.
 * All progress streams as `subagent` events so each subagent shows its live
 * work in its own row/window under the parent task.
 */
/** Cumulative subagent budget per PARENT TASK, across every `spawn_subagents`/
 *  `run_swarm` call the parent makes over its lifetime. Per-call (8) and
 *  per-batch (MAX_PARALLEL) limits alone don't stop a parent from calling
 *  spawn_subagents repeatedly across its up-to-500-step ReAct loop — this is
 *  the backstop against that fan-out (a slow-motion fork bomb). */
const MAX_SUBAGENTS_PER_TASK = 40

/**
 * Bounded per-node re-dispatch budget for FAILED subagents (§2.17). After a
 * batch settles, the parent audits it and re-runs each failed node this many
 * times before escalating loudly — small on purpose: a subagent that fails
 * even after a fresh attempt is escalated, not retried indefinitely. Every
 * re-dispatch still counts against `MAX_SUBAGENTS_PER_TASK` and the cumulative
 * `subAgentTokenBudget`, so retries can never breach the per-task ceilings.
 */
const SUBAGENT_RETRY_CAP = 1

export class SubAgentService implements ISubAgentService {
  /** subAgentId → resolver for a blocked subagent awaiting user guidance. */
  private readonly blocked = new Map<string, (guidance: string | null) => void>()
  /** subAgentId → queued user guidance to inject at the next step boundary. */
  private readonly guidance = new Map<string, string[]>()
  /** parentTaskId → total subagents spawned so far (across every batch call). */
  private readonly spawnCounts = new Map<string, number>()
  /** parentTaskId → cumulative subagent tokens (input+output) spent so far. */
  private readonly tokenCounts = new Map<string, number>()
  private idSeq = 0

  constructor(
    private readonly provider: IProviderService,
    private readonly tools: IToolRegistry,
    private readonly bus: IEventBus,
    private readonly getCwd: () => string,
    private readonly approval?: IApprovalService,
    private readonly artifacts?: ArtifactPersistence,
    /** Lazy access to identity / knowledge graph / episodic memory. */
    private readonly mem?: SubAgentMemory,
    /** Live operational limits (parallelism, per-subagent steps, intervention
     *  timeout) from settings. Optional — falls back to the defaults. */
    private readonly getLimits?: () => {
      subAgentMaxParallel: number
      subAgentMaxSteps: number
      subAgentInterventionMs: number
      subAgentTokenBudget: number
    },
    /** Per-subagent provider overrides (model tier + reasoning effort). Called
     *  once per turn with the running subagent's selection context ({@link
     *  SubAgentModelContext}: role/task/context) so the composition root can
     *  AUTO-SELECT the model by task type / capability / context size (§2.20) —
     *  the explicit `provider.subAgentModel` override still wins verbatim. The
     *  `ctx` is optional so a context-free call falls back to the override/main
     *  model exactly as before. Optional — omitted means subagents use the
     *  configured main model. */
    private readonly getModelOpts?: (ctx?: SubAgentModelContext) => ProviderCallOptions,
    /** Persist EACH settled subagent's result, keyed by the parent task id
     *  (§2.18), so a batch's per-node outcomes survive beyond the aggregate
     *  string. Optional — undefined (no db) → persistence is a no-op and the
     *  batch behaves exactly as before. Additive: never replaces `lastResults`
     *  or the aggregate summary. */
    private readonly subAgentResults?: SubAgentPersistence
  ) {}

  private get maxParallel(): number { return this.getLimits?.().subAgentMaxParallel ?? MAX_PARALLEL }
  private get maxSubSteps(): number { return this.getLimits?.().subAgentMaxSteps ?? MAX_SUB_STEPS }
  private get interventionMs(): number { return this.getLimits?.().subAgentInterventionMs ?? INTERVENTION_TIMEOUT_MS }
  private get tokenBudget(): number { return this.getLimits?.().subAgentTokenBudget ?? 0 }

  async spawnBatch(
    parentTaskId: string,
    workspace: WorkspaceId,
    specs: SubAgentSpec[],
    signal: AbortSignal
  ): Promise<string> {
    const valid = (specs ?? []).filter((s) => s && typeof s.task === 'string' && s.task.trim())
    if (valid.length === 0) return 'No subagents to spawn — provide at least one { role, task }.'

    // Cumulative per-parent-task budget: refuse further spawns once the
    // running total for this task hits the ceiling, rather than letting a
    // long-running task (up to 500 ReAct steps) call spawn_subagents/run_swarm
    // repeatedly for effectively unbounded fan-out.
    const spawnedSoFar = this.spawnCounts.get(parentTaskId) ?? 0
    if (spawnedSoFar >= MAX_SUBAGENTS_PER_TASK) {
      return (
        `Refused: this task has already spawned ${spawnedSoFar} subagents, which reaches the ` +
        `per-task limit (${MAX_SUBAGENTS_PER_TASK}). Consolidate remaining work into fewer, ` +
        `larger subagent tasks instead of spawning more batches.`
      )
    }
    const allowed = Math.max(0, MAX_SUBAGENTS_PER_TASK - spawnedSoFar)
    const truncatedCount = valid.length - Math.min(valid.length, allowed)
    const capped = valid.slice(0, allowed)
    // delete+set moves this task to the END of the Map's insertion order, so it
    // is the MOST-recently-used — `pruneSpawnCounts` (which evicts oldest-first)
    // then never evicts a live, actively-spawning parent's counter.
    this.spawnCounts.delete(parentTaskId)
    this.spawnCounts.set(parentTaskId, spawnedSoFar + capped.length)
    this.pruneSpawnCounts()

    // Assign stable ids so dependencies can be declared + resolved into a DAG.
    const used = new Set<string>()
    const nodes: SubAgentNode[] = capped.map((s, i) => {
      let id = (s.id && s.id.trim()) || `a${i + 1}`
      while (used.has(id)) id = `${id}_${i}`
      used.add(id)
      return { ...s, id }
    })

    const results = await this.schedule(parentTaskId, workspace, nodes, signal)
    // Audit the settled batch (§2.17): if any node ended `failed`, bounded-
    // re-dispatch the recoverable ones and, if any remain failed, escalate
    // loudly via the error contract. No-op when every node completed, so
    // all-completed batches behave EXACTLY as before (¬C(X) — Property 15).
    await this.auditFailedBatch(parentTaskId, workspace, nodes, results, signal)
    // §2.18: persist EACH subagent's FINAL result (post-audit, so retries are
    // reflected), keyed by the parent task id, so the batch's per-node outcomes
    // survive beyond the aggregate string. Purely additive — the aggregate +
    // `lastResults` below are unchanged. No-op when no store is injected.
    this.persistResults(parentTaskId, results)
    const warnings = supervise(results)
    this.emitSupervisor(parentTaskId, workspace, results, warnings)
    let out = renderAggregate(results, warnings, this.artifacts?.list(workspace, 50) ?? [])
    if (truncatedCount > 0) {
      out += `\n\nNOTE: ${truncatedCount} requested subagent(s) were NOT run — this task has ` +
        `reached its per-task subagent limit (${MAX_SUBAGENTS_PER_TASK}).`
    }
    // Stash the structured results so spawnBatchDetailed (which re-runs this
    // method) can surface them. Return the string for the plain spawnBatch path.
    this.lastResults = results.map((r) => ({
      id: r.id,
      status: r.status,
      summary: r.summary,
      filesTouched: r.filesTouched,
      ...(r.error ? { error: r.error } : {})
    }))
    return out
  }

  /** Structured results from the most recent {@link spawnBatch} call, consumed
   *  synchronously by {@link spawnBatchDetailed}. */
  private lastResults: SubAgentRunResult[] = []

  async spawnBatchDetailed(
    parentTaskId: string,
    workspace: WorkspaceId,
    specs: SubAgentSpec[],
    signal: AbortSignal
  ): Promise<{ text: string; results: SubAgentRunResult[] }> {
    const text = await this.spawnBatch(parentTaskId, workspace, specs, signal)
    return { text, results: this.lastResults }
  }

  /** Bound the tracking map itself so a very long-running app session with many
   *  distinct tasks doesn't grow it forever (each entry is a tiny int, but the
   *  map should still have a ceiling for defense-in-depth). */
  private pruneSpawnCounts(): void {
    const MAX_TRACKED_TASKS = 2_000
    pruneCounterMap(this.spawnCounts, MAX_TRACKED_TASKS)
    // tokenCounts is written per running task (addTokens) and, like spawnCounts,
    // is never keyed-deleted on task completion — bound it too so a long-lived
    // session with many distinct parent tasks can't grow it without limit.
    pruneCounterMap(this.tokenCounts, MAX_TRACKED_TASKS)
  }

  /**
   * Persist each settled subagent's FINAL result keyed by the parent task id
   * (§2.18 / Property 16). Called once per {@link spawnBatch}, AFTER the audit
   * (task 5.2) has merged any retry outcomes into `results`, so the persisted
   * status reflects the true post-retry result. Additive — the aggregate
   * summary + `lastResults` are unchanged; a batch WITHOUT a store still runs
   * and returns identically (the guard makes persistence a no-op). Best-effort:
   * a persistence failure is logged, never thrown (it must never crash a batch).
   */
  private persistResults(parentTaskId: string, results: SubAgentResult[]): void {
    if (!this.subAgentResults) return
    for (const r of results) {
      try {
        this.subAgentResults.insert({
          parentTaskId,
          subAgentId: r.subAgentId,
          role: r.role,
          title: r.title,
          status: r.status,
          summary: r.summary,
          filesTouched: r.filesTouched,
          ...(r.error !== undefined ? { error: r.error } : {})
        })
      } catch (err) {
        log.debug('subagent result persist failed', err)
      }
    }
  }

  /**
   * Audit a settled batch and ACT on failures (§2.17 / Property 14). Today's
   * `supervise()` only appends a warning string — a failed subagent is neither
   * retried nor escalated, so the parent silently proceeds on incomplete work.
   *
   * This adds a bounded audit/retry loop AROUND the existing scheduler (never
   * inside it — the DAG scheduling in {@link schedule} is unchanged):
   *   • A failed node is RE-DISPATCHED only when every dependency it declared is
   *     now `completed` — so a node whose upstream is still failed (or a cycle /
   *     unknown-dependency validation failure, whose dep never completes) is NOT
   *     retried and stays failed. Recoverable nodes re-run through the SAME
   *     {@link schedule} path for up to {@link SUBAGENT_RETRY_CAP} rounds, and a
   *     retried node that completes flips to `completed` (merged in place).
   *   • Retries respect the SAME safety accounting as the initial dispatch: they
   *     count against `MAX_SUBAGENTS_PER_TASK` via `spawnCounts`, and a retry is
   *     skipped once the cumulative `subAgentTokenBudget` is exhausted — a retry
   *     can never push either ceiling past its limit.
   *   • If one or more nodes are STILL failed after the bounded retries, escalate
   *     loudly with `reportError({ code: 'subagent.batch_failed', … })` — IN
   *     ADDITION to (never replacing) the supervisor warning + `emitSupervisor`.
   *
   * Mutates `results` in place so the aggregate summary, supervisor row, and
   * `spawnBatchDetailed` all reflect the final post-retry outcomes. Never throws.
   */
  private async auditFailedBatch(
    parentTaskId: string,
    workspace: WorkspaceId,
    nodes: SubAgentNode[],
    results: SubAgentResult[],
    signal: AbortSignal
  ): Promise<void> {
    // ¬C(X): a batch with no failure behaves exactly as before — no audit, no
    // retry, no escalation (Property 15 preservation).
    if (!results.some((r) => r.status === 'failed')) return

    for (let round = 0; round < SUBAGENT_RETRY_CAP; round++) {
      if (signal.aborted) break
      // A budget-exhausted retry stops before dispatching another turn.
      if (this.tokenBudgetExceeded(parentTaskId)) break

      const statusById = new Map(results.map((r) => [r.id, r.status]))
      // A failed node is recoverable only if EVERY declared dependency has now
      // COMPLETED. Keeping unknown/self deps in this check (they never reach
      // `completed`) means cycle + unknown-dependency validation failures are
      // never retried — only genuine execution failures with satisfied deps are.
      const recoverable = nodes.filter((n) => {
        if (statusById.get(n.id) !== 'failed') return false
        return (n.dependsOn ?? [])
          .filter((d) => d !== n.id)
          .every((d) => statusById.get(d) === 'completed')
      })
      if (recoverable.length === 0) break

      // Re-dispatch counts against the cumulative per-task ceiling via the SAME
      // `spawnCounts` accounting the initial dispatch used — so retries can't
      // exceed `MAX_SUBAGENTS_PER_TASK`.
      const spawnedSoFar = this.spawnCounts.get(parentTaskId) ?? 0
      const remaining = Math.max(0, MAX_SUBAGENTS_PER_TASK - spawnedSoFar)
      if (remaining === 0) break
      const retryNodes = recoverable.slice(0, remaining)
      this.spawnCounts.delete(parentTaskId)
      this.spawnCounts.set(parentTaskId, spawnedSoFar + retryNodes.length)
      this.pruneSpawnCounts()

      // Every dependency of a recoverable node has completed, so it is runnable
      // standalone; drop the (satisfied) dep edges so the re-run through
      // `schedule` doesn't flag the completed upstreams as unknown ids.
      const retryIds = new Set(retryNodes.map((n) => n.id))
      const scheduled: SubAgentNode[] = retryNodes.map((n) => ({
        ...n,
        dependsOn: (n.dependsOn ?? []).filter((d) => retryIds.has(d))
      }))

      const retried = await this.schedule(parentTaskId, workspace, scheduled, signal)
      // Merge retry outcomes in place — a retried node that completes flips to completed.
      for (const rr of retried) {
        const idx = results.findIndex((r) => r.id === rr.id)
        if (idx >= 0) results[idx] = rr
      }
    }

    // Loud escalation if the bounded retries didn't clear every failure. This is
    // ADDITIVE to the supervisor warning string + `emitSupervisor` below.
    const stillFailed = results.filter((r) => r.status === 'failed')
    if (stillFailed.length > 0) {
      const detail = stillFailed
        .map((r) => `${r.id} [${r.role}]: ${r.error ?? 'unknown error'}`)
        .join('; ')
      reportError(this.bus, {
        code: 'subagent.batch_failed',
        source: 'subagent',
        severity: 'warning',
        userMessage: `${stillFailed.length} subagent${stillFailed.length === 1 ? '' : 's'} failed after retry.`,
        error: detail,
        recoverable: true
      })
    }
  }

  /**
   * Run the subagent DAG in dependency-ordered waves: each wave is the set of
   * not-yet-run nodes whose dependencies have all finished, executed with
   * bounded parallelism. Dependents receive their upstreams' summaries + the
   * shared artifacts as context. A dependency cycle (or a dep that never
   * resolves) is broken by force-running the remainder rather than deadlocking.
   */
  private schedule(
    parentTaskId: string,
    workspace: WorkspaceId,
    nodes: SubAgentNode[],
    signal: AbortSignal
  ): Promise<SubAgentResult[]> {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    const done = new Map<string, SubAgentResult>()
    const remaining = new Set(nodes.map((n) => n.id))
    const inFlight = new Set<string>()
    // Subagents currently parked in a `blocked` (awaiting-guidance) wait — they
    // don't count against the running-concurrency cap, so a blocked agent can't
    // starve the rest of the wave.
    let blocked = 0

    const failNode = (id: string, error: string): void => {
      const node = byId.get(id)
      if (!node) return
      done.set(id, {
        id,
        subAgentId: id,
        role: node.role || 'Assistant',
        title: deriveTitle(node.task),
        status: 'failed',
        summary: `Not run: ${error}`,
        filesTouched: [],
        error
      })
      remaining.delete(id)
      this.emit(parentTaskId, workspace, id, node.role || 'Assistant', deriveTitle(node.task), 'failed', {
        error,
        detail: `Not run: ${error}`
      })
    }

    // Validate the DAG up front and FAIL CLOSED. Force-running a cycle (the old
    // behavior) executed dependents without their upstream context — the exact
    // out-of-order corruption dependsOn exists to prevent. An unknown id is a
    // caller typo, silently ignoring it has the same effect.
    for (const node of nodes) {
      const unknown = (node.dependsOn ?? []).filter((dep) => dep !== node.id && !byId.has(dep))
      if (unknown.length > 0) {
        failNode(node.id, `unknown dependency id(s): ${unknown.join(', ')} — declared dependencies must match spawned agent ids.`)
      }
    }
    for (const id of findDependencyCycles(nodes, byId)) {
      if (!done.has(id)) failNode(id, 'dependency cycle detected — restructure dependsOn so it forms a DAG.')
    }

    const depsMet = (id: string): boolean =>
      (byId.get(id)?.dependsOn ?? [])
        .filter((d) => byId.has(d) && d !== id)
        .every((d) => done.get(d)?.status === 'completed' || done.has(d))

    return new Promise<SubAgentResult[]>((resolveAll) => {
      const finalize = (): SubAgentResult[] =>
        nodes.map(
          (n) =>
            done.get(n.id) ?? {
              id: n.id,
              subAgentId: n.id,
              role: n.role || 'Assistant',
              title: deriveTitle(n.task),
              status: 'failed' as const,
              summary: 'Not run (parent task cancelled).',
              filesTouched: [],
              error: 'cancelled'
            }
        )

      // Rolling dispatcher: keep up to `maxParallel` RUNNING (non-blocked)
      // subagents in flight; the instant any node settles (or a peer blocks and
      // frees its slot), dispatch the next node whose dependencies are met —
      // so a dependent starts as soon as its upstream finishes instead of
      // waiting for a whole wave barrier.
      const pump = (): void => {
        if (remaining.size === 0 && inFlight.size === 0) { resolveAll(finalize()); return }
        const max = this.maxParallel
        while (inFlight.size - blocked < max) {
          const ready = [...remaining].filter((id) => !inFlight.has(id) && depsMet(id))
          // Nothing ready and nothing running should be impossible now that
          // cycles/unknown deps fail during validation — treat any residue as a
          // scheduler invariant violation and fail it visibly instead of
          // force-running dependents without their upstream context.
          if (ready.length === 0 && inFlight.size === 0 && remaining.size > 0) {
            for (const id of [...remaining]) {
              failNode(id, 'unschedulable: its dependencies never became runnable.')
            }
            resolveAll(finalize())
            return
          }
          const id = ready[0]
          if (id === undefined) break
          inFlight.add(id)
          const node = byId.get(id)!
          const hooks: RunHooks = {
            onBlock: () => { blocked++; pump() },
            onUnblock: () => { blocked = Math.max(0, blocked - 1) }
          }
          void this.runOne(parentTaskId, workspace, node, signal, this.upstreamContext(node, byId, done, workspace), hooks)
            .then((res) => {
              done.set(id, res)
              inFlight.delete(id)
              remaining.delete(id)
              pump()
            })
            .catch((err) => {
              done.set(id, {
                id, subAgentId: id, role: node.role || 'Assistant', title: deriveTitle(node.task),
                status: 'failed', summary: 'Subagent crashed.', filesTouched: [], error: errorMessage(err)
              })
              inFlight.delete(id)
              remaining.delete(id)
              pump()
            })
        }
      }
      pump()
    })
  }

  /** Assemble the context a dependent inherits: upstream summaries + artifacts. */
  private upstreamContext(
    node: SubAgentNode,
    byId: Map<string, SubAgentNode>,
    done: Map<string, SubAgentResult>,
    workspace: WorkspaceId
  ): string {
    const parts: string[] = []
    const deps = (node.dependsOn ?? []).filter((d) => byId.has(d))
    const upstream = deps.map((d) => done.get(d)).filter((r): r is SubAgentResult => Boolean(r))
    if (upstream.length > 0) {
      const lines = upstream.map((r) => {
        const tag = r.status === 'completed' ? 'done' : 'FAILED'
        const files = r.filesTouched.length ? ` [files: ${r.filesTouched.slice(0, 6).map(base).join(', ')}]` : ''
        return `- (${tag}) ${r.title}: ${truncate(r.summary, 240)}${files}`
      })
      parts.push(`UPSTREAM RESULTS (tasks you depend on):\n${lines.join('\n')}`)
    }
    const arts = this.artifacts?.list(workspace, 30) ?? []
    if (arts.length > 0) {
      parts.push(
        `SHARED ARTIFACTS you can read with read_artifact(name): ${arts.map((a) => `"${a.name}"`).join(', ')}.`
      )
    }
    return parts.join('\n\n')
  }

  prompt(subAgentId: string, text: string): boolean {
    const guidance = text.trim()
    if (!guidance) return false
    const resolver = this.blocked.get(subAgentId)
    if (resolver) {
      this.blocked.delete(subAgentId)
      resolver(guidance)
      return true
    }
    // Steer a still-running subagent: queue for the next step boundary.
    const q = this.guidance.get(subAgentId)
    if (q) {
      q.push(guidance)
      return true
    }
    // Unknown/finished subagent.
    return false
  }

  // ── one subagent ────────────────────────────────────────────────────────────
  private async runOne(
    parentTaskId: string,
    workspace: WorkspaceId,
    node: SubAgentNode,
    parentSignal: AbortSignal,
    upstreamContext = '',
    hooks: RunHooks = {}
  ): Promise<SubAgentResult> {
    const subAgentId = `sa_${(++this.idSeq).toString(36)}_${Date.now().toString(36)}`
    const loop = new SubLoopDetector()
    const role = (node.role || 'Assistant').trim()
    const title = deriveTitle(node.task)
    // Per-subagent model-selection context (§2.20): the subtask's role/task/
    // context drive the auto-select heuristic in the injected `getModelOpts`.
    // Stable for this subagent, so its model tier is consistent across turns.
    const modelCtx: SubAgentModelContext = {
      role,
      task: node.task,
      ...(node.context ? { context: node.context } : {})
    }
    this.guidance.set(subAgentId, [])
    this.emit(parentTaskId, workspace, subAgentId, role, title, 'spawned', { detail: 'Starting…' })

    // Episode telemetry — recorded on finish so the ecosystem learns from
    // subagent work too (KG task node + future experience recall).
    const startedAt = Date.now()
    const toolsUsed = new Set<string>()
    const errors: { tool: string; message: string }[] = []
    let steps = 0
    let subTokens = 0

    const filesTouched: string[] = []
    // Closure that stamps the DAG node id onto every result, records the episode
    // once at the single terminal point, and resolves.
    const fin = (status: 'completed' | 'failed', error?: string, summary?: string): SubAgentResult => {
      // Observability: per-subagent cost/timing (surfaced to the log so an
      // expensive swarm run can be diagnosed agent-by-agent).
      log.info(`subagent "${title}" ${status}: ${steps} steps, ~${subTokens} tokens, ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
      this.recordEpisode(parentTaskId, workspace, node, status, startedAt, steps, [...toolsUsed], filesTouched, errors, error)
      return this.finish(parentTaskId, workspace, node.id, subAgentId, role, title, status, filesTouched, error, summary)
    }

    try {
      // Fold the shared memory ecosystem (owner identity + knowledge graph +
      // past experience for this kind of task) into the subagent's system
      // prompt, so it inherits durable context instead of starting blind.
      const memoryContext = this.buildMemoryContext(workspace, node.task)
      const system = memoryContext
        ? `${buildSystemPrompt(role, this.safeCwd())}\n\n${memoryContext}`
        : buildSystemPrompt(role, this.safeCwd())
      const messages: ChatMessage[] = [
        { role: 'system', content: system },
        { role: 'user', content: buildTaskPrompt(node, upstreamContext) }
      ]
      const toolDefs = this.subAgentTools(workspace)

      const maxSubSteps = this.maxSubSteps
      for (let step = 0; step < maxSubSteps; step++) {
        if (parentSignal.aborted) return fin('failed', 'Parent task cancelled.')
        // Enforce the parent task's cumulative subagent token budget: stop this
        // subagent cleanly before another expensive turn if the shared budget
        // is exhausted (a fan-out of many subagents can't burn tokens forever).
        if (this.tokenBudgetExceeded(parentTaskId)) {
          return fin(
            'failed',
            'subagent token budget exhausted before the task finished.',
            'Stopped: the task\u2019s subagent token budget was exhausted.'
          )
        }
        steps++
        // Drain any user guidance queued while working (steer mid-flight).
        this.drainGuidance(subAgentId, messages)

        let turn: { text: string; toolCalls: PendingCall[]; usage: { input: number; output: number } }
        try {
          turn = await this.streamTurn(messages, toolDefs, parentSignal, (msg) =>
            this.emit(parentTaskId, workspace, subAgentId, role, title, 'working', { detail: msg }), modelCtx
          )
        } catch (err) {
          errors.push({ tool: '', message: errorMessage(err) })
          const guidance = await this.recover(parentTaskId, workspace, subAgentId, role, title, errorMessage(err), parentSignal, hooks)
          if (guidance === null) return fin('failed', errorMessage(err))
          messages.push({ role: 'user', content: `[user guidance after a failure] ${guidance}` })
          continue
        }
        const turnTokens = turn.usage.input + turn.usage.output
        subTokens += turnTokens
        this.addTokens(parentTaskId, turnTokens)

        const calls = turn.toolCalls.map((c) => ({ id: c.id, name: c.name, input: parseInput(c.inputJson) }))
        messages.push({ role: 'assistant', content: turn.text, toolUses: calls.length ? calls : undefined })

        if (calls.length === 0) {
          const summary = turn.text.trim() || 'Completed with no summary.'
          this.emit(parentTaskId, workspace, subAgentId, role, title, 'working', { detail: 'Finishing…' })
          return fin('completed', undefined, summary)
        }

        const toolResults: ToolResultPayload[] = []
        for (const call of calls) {
          if (parentSignal.aborted) return fin('failed', 'Parent task cancelled.')
          toolsUsed.add(call.name)
          // Loop guard: if the subagent repeats the same tool+args 3× in a row
          // it's stuck — return an error instead of executing, so it adapts
          // rather than burning its whole step budget on the same dead call.
          if (loop.record(call.name, JSON.stringify(call.input))) {
            const text = `Tool ${call.name}: repeated with identical arguments 3× — breaking the loop. Try a different approach.`
            errors.push({ tool: call.name, message: 'loop detected' })
            toolResults.push({ toolUseId: call.id, content: text, isError: true })
            continue
          }
          // Only record a file as "touched" for DESTRUCTIVE (write/edit) tools.
          // Counting read-only tools that merely take a `path` produced bogus
          // supervisor conflict warnings between subagents that only READ the
          // same file.
          const isWrite = isDestructiveAware(this.tools) && this.tools.isDestructive(call.name)
          const path = typeof call.input.path === 'string' ? call.input.path.trim() : ''
          if (isWrite && path && !filesTouched.includes(path)) filesTouched.push(path)
          this.emit(parentTaskId, workspace, subAgentId, role, title, 'working', {
            toolName: call.name,
            detail: describeCall(call.name, call.input)
          })
          const result = await this.executeTool(parentTaskId, workspace, subAgentId, call, parentSignal)
          if (result.isError) errors.push({ tool: call.name, message: result.text })
          toolResults.push({ toolUseId: call.id, content: compact(result.text), isError: result.isError })
        }
        messages.push({ role: 'user', content: '', toolResults })
      }

      // Hit the step ceiling with the task still unfinished. Reporting this as
      // "completed" made parents and swarm waves treat unfinished work as done
      // and skip re-dispatch — the definition of a silent failure.
      return fin('failed', 'step limit reached before finishing.', 'Reached the step limit before finishing; partial progress only.')
    } catch (err) {
      // Absolute backstop — a subagent failure must never crash the parent.
      log.error('subagent crashed', subAgentId, err)
      return fin('failed', errorMessage(err))
    } finally {
      this.guidance.delete(subAgentId)
      this.blocked.delete(subAgentId)
    }
  }

  /** Stream one assistant turn (text + tool calls) from the provider. Runs on
   *  the subagent model/effort tier (getModelOpts) and returns token usage so
   *  the caller can enforce the per-task subagent token budget. */
  private async streamTurn(
    messages: ChatMessage[],
    toolDefs: ToolDefinition[],
    signal: AbortSignal,
    onNotice?: (msg: string) => void,
    modelCtx?: SubAgentModelContext
  ): Promise<{ text: string; toolCalls: PendingCall[]; usage: { input: number; output: number } }> {
    const pending: PendingCall[] = []
    let text = ''
    const usage = { input: 0, output: 0 }
    // Pass the subtask's selection context so the model tier is AUTO-SELECTED
    // per subagent (override honored; else registry-derived by task/capability/
    // size — §2.20). A context-free call keeps the prior override/main behavior.
    const opts = this.getModelOpts?.(modelCtx)
    for await (const ev of this.provider.stream(messages, toolDefs, signal, opts)) {
      if (signal.aborted) break
      if (ev.type === 'text' && ev.text) text += ev.text
      else if (ev.type === 'tool_use') pending.push({ id: ev.toolId ?? `t${pending.length}`, name: ev.toolName ?? '', inputJson: '' })
      else if (ev.type === 'tool_input') {
        const cur = pending[pending.length - 1]
        if (cur && ev.inputJson) cur.inputJson += ev.inputJson
      } else if (ev.type === 'usage' && ev.usage) {
        usage.input += ev.usage.inputTokens ?? 0
        usage.output += ev.usage.outputTokens ?? 0
      } else if (ev.type === 'notice') {
        if (ev.message && onNotice) onNotice(ev.message)
      } else if (ev.type === 'error') {
        throw new Error(ev.message ?? 'provider stream error')
      }
    }
    return { text, toolCalls: pending, usage }
  }

  private addTokens(parentTaskId: string, n: number): void {
    if (n > 0) this.tokenCounts.set(parentTaskId, (this.tokenCounts.get(parentTaskId) ?? 0) + n)
  }

  private tokenBudgetExceeded(parentTaskId: string): boolean {
    const budget = this.tokenBudget
    return budget > 0 && (this.tokenCounts.get(parentTaskId) ?? 0) >= budget
  }

  /** Execute a tool with transient-failure retry + destructive-tool approval. */
  private async executeTool(
    parentTaskId: string,
    workspace: WorkspaceId,
    subAgentId: string,
    call: { id: string; name: string; input: Record<string, unknown> },
    signal: AbortSignal
  ): Promise<ToolResult> {
    if (!this.tools.has(call.name)) return { text: `Unknown tool: ${call.name}`, isError: true }
    // Malformed argument JSON → error back to the model rather than running the
    // tool with empty/default args. (Checked before the __-key strip below,
    // which would otherwise remove the sentinel.)
    if (call.input[PARSE_ERROR_KEY]) {
      return { text: `Tool ${call.name}: arguments were not valid JSON. Re-issue the call with a well-formed JSON object.`, isError: true }
    }
    // Inject scope + producer so artifact/identity tools isolate per conversation
    // and attribute writes to this subagent. Strip model-supplied `__`-keys first
    // so the model can't override the trusted scope/producer fields.
    const modelInput: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(call.input)) if (!k.startsWith('__')) modelInput[k] = v
    const input = { ...modelInput, __scope: workspace, __workspace: workspace, __subAgentId: subAgentId }

    // Route through the same approval flow as the parent. ALWAYS call request()
    // (when present) with the true destructive flag and let the service apply
    // the policy — so `confirm-all` prompts for a subagent's safe tools too,
    // matching the parent orchestrator.
    if (this.approval) {
      const destructive = isDestructiveAware(this.tools) && this.tools.isDestructive(call.name)
      const reason = isDestructiveAware(this.tools) ? this.tools.approvalReason?.(call.name, input) : undefined
      // Show only the model-supplied arguments (hide injected __scope/__* fields).
      const shown: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(input)) if (!k.startsWith('__')) shown[k] = v
      const approved = await this.approval.request(
        {
          taskId: parentTaskId,
          toolId: `${subAgentId}:${call.id}`,
          toolName: call.name,
          workspace,
          destructive,
          toolInput: shown,
          ...(reason ? { reason } : {})
        },
        signal
      )
      if (!approved) return { text: `Tool ${call.name} denied by user.`, isError: true }
    }

    let last: ToolResult = { text: `Tool ${call.name} did not run`, isError: true }
    for (let attempt = 0; attempt <= TOOL_RETRIES; attempt++) {
      if (signal.aborted) return { text: `Tool ${call.name} aborted`, isError: true }
      last = await this.tools.execute(call.name, input, signal)
      if (!last.isError) return last
      // Only retry TRANSIENT failures (timeouts/network); hand logical errors
      // straight to the model so it can adapt (that's ReAct-level recovery).
      if (!isTransient(last.text)) return last
      await delay(300 * (attempt + 1))
    }
    return last
  }

  /** Blocked-state recovery: emit `blocked`, await user guidance or time out. */
  private recover(
    parentTaskId: string,
    workspace: WorkspaceId,
    subAgentId: string,
    role: string,
    title: string,
    error: string,
    parentSignal: AbortSignal,
    hooks?: RunHooks
  ): Promise<string | null> {
    // If the user already queued guidance while it was working, use it now.
    const queued = this.guidance.get(subAgentId)
    if (queued && queued.length > 0) return Promise.resolve(queued.shift() as string)

    this.emit(parentTaskId, workspace, subAgentId, role, title, 'blocked', {
      error,
      detail: 'Hit an error — waiting for your guidance (or it will stop).'
    })
    // Free the scheduler slot while blocked so peers/independent branches keep
    // running instead of the whole wave freezing for up to the intervention
    // timeout. The slot is re-taken when guidance arrives or it times out.
    hooks?.onBlock?.()
    return new Promise<string | null>((resolve) => {
      let unblocked = false
      const done = (g: string | null): void => {
        clearTimeout(timer)
        parentSignal.removeEventListener('abort', onAbort)
        if (!unblocked) { unblocked = true; hooks?.onUnblock?.() }
        resolve(g)
      }
      const timer = setTimeout(() => { this.blocked.delete(subAgentId); done(null) }, this.interventionMs)
      const onAbort = (): void => { this.blocked.delete(subAgentId); done(null) }
      parentSignal.addEventListener('abort', onAbort, { once: true })
      this.blocked.set(subAgentId, (g) => done(g))
    })
  }

  private drainGuidance(subAgentId: string, messages: ChatMessage[]): void {
    const q = this.guidance.get(subAgentId)
    if (!q || q.length === 0) return
    const merged = q.splice(0, q.length).join('\n')
    messages.push({ role: 'user', content: `[user guidance] ${merged}` })
  }

  private subAgentTools(workspace: WorkspaceId): ToolDefinition[] {
    return (this.tools.listFor(workspace) as ToolDefinition[]).filter((d) => !SPAWN_TOOL_NAMES.has(d.function?.name ?? ''))
  }

  /**
   * Build the subagent's slice of the shared memory ecosystem, scoped to its
   * task: the owner-identity block, relevant knowledge-graph recall, and past
   * experience (successes to imitate / failures to avoid) for work like this.
   * Each block is token-budgeted inside its own service. Best-effort — any
   * failure just yields less context, never a crash.
   */
  private buildMemoryContext(workspace: WorkspaceId, task: string): string {
    const parts: string[] = []
    try {
      const identity = this.mem?.identity?.()?.contextFor(workspace, workspace)
      if (identity) parts.push(identity)
    } catch (err) { log.debug('identity context failed', err) }
    try {
      const kg = this.mem?.knowledge?.()?.contextFor(workspace, workspace, task)
      if (kg) parts.push(kg)
    } catch (err) { log.debug('knowledge context failed', err) }
    try {
      const exp = this.mem?.episodes?.()?.experienceFor(workspace, workspace, task)
      if (exp) parts.push(exp)
    } catch (err) { log.debug('experience context failed', err) }
    try {
      const skills = this.mem?.marketplace?.()?.skillContextFor(workspace)
      if (skills) parts.push(skills)
    } catch (err) { log.debug('skill context failed', err) }
    return parts.join('\n\n')
  }

  /**
   * Record this subagent run as an episode so the ecosystem learns from it —
   * future tasks (parent or subagent) recall it via experienceFor, and the
   * knowledge graph gains a task node. Attributed to the parent's session so
   * subagent work links back to the conversation. Best-effort + off the loop.
   */
  private recordEpisode(
    parentTaskId: string,
    workspace: WorkspaceId,
    node: SubAgentNode,
    status: 'completed' | 'failed',
    startedAt: number,
    stepCount: number,
    toolsUsed: string[],
    filesTouched: string[],
    errors: { tool: string; message: string }[],
    error?: string
  ): void {
    const episodes = this.mem?.episodes?.()
    if (!episodes) return
    try {
      episodes.record({
        taskId: parentTaskId,
        workspace,
        scope: workspace,
        goal: `[${node.role || 'subagent'}] ${node.task}`,
        startedAt,
        outcome: status === 'completed' ? 'end_turn' : 'error',
        stepCount,
        toolsUsed,
        filesTouched,
        errors: error && errors.length === 0 ? [{ tool: '', message: error }] : errors
      })
    } catch (err) {
      log.debug('subagent episode record failed', err)
    }
  }

  private finish(
    parentTaskId: string,
    workspace: WorkspaceId,
    id: string,
    subAgentId: string,
    role: string,
    title: string,
    status: 'completed' | 'failed',
    filesTouched: string[],
    error?: string,
    summary?: string
  ): SubAgentResult {
    this.emit(parentTaskId, workspace, subAgentId, role, title, status, {
      ...(error ? { error } : {}),
      detail: status === 'completed' ? 'Done.' : `Failed: ${error ?? 'unknown error'}`
    })
    return { id, subAgentId, role, title, status, summary: summary ?? (error ? `Failed: ${error}` : 'Done.'), filesTouched, error }
  }

  /** Emit a Supervisor row summarizing the batch (conflicts/failures/quality). */
  private emitSupervisor(
    parentTaskId: string,
    workspace: WorkspaceId,
    results: SubAgentResult[],
    warnings: string[]
  ): void {
    if (results.length < 2 && warnings.length === 0) return
    const ok = results.filter((r) => r.status === 'completed').length
    const detail = warnings.length > 0
      ? `${warnings.length} issue(s): ${truncate(warnings.join(' | '), 200)}`
      : `Reviewed ${results.length} subagents — ${ok} ok, no conflicts detected.`
    this.emit(parentTaskId, workspace, `${parentTaskId}:supervisor`, 'Supervisor', 'Reviewed subagent results', 'completed', {
      detail,
      ...(warnings.length > 0 ? { error: truncate(warnings.join(' | '), 400) } : {})
    })
  }

  private emit(
    taskId: string,
    workspace: WorkspaceId,
    subAgentId: string,
    role: string,
    title: string,
    status: SubAgentStatus,
    extra?: { detail?: string; toolName?: string; error?: string }
  ): void {
    const ev: AgentEvent = {
      type: 'subagent',
      taskId,
      workspace,
      subAgentId,
      role,
      title,
      status,
      ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
      ...(extra?.toolName !== undefined ? { toolName: extra.toolName } : {}),
      ...(extra?.error !== undefined ? { error: extra.error } : {})
    }
    this.bus.emit('agent:event', ev)
  }

  private safeCwd(): string {
    try { return this.getCwd() } catch { return '' }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────
function buildSystemPrompt(role: string, cwd: string): string {
  const lines = [
    `You are a focused SUBAGENT working as: ${role}.`,
    'You were dispatched by a parent orchestrator to complete ONE well-scoped task and report back. ' +
      'Work autonomously and efficiently: before each tool call, write one short sentence on what you are ' +
      'about to do, then do it. Do NOT ask the parent for clarification mid-task — make a reasonable ' +
      'decision and proceed. When the task is complete, end WITHOUT calling any tool and give a concise ' +
      'summary of exactly what you changed (files, key decisions) so the parent can build on it.',
    'VERIFY, do not assert: only claim an action you actually performed via a tool this turn. If a tool ' +
      'fails, adapt and try another approach rather than giving up.'
  ]
  if (cwd) {
    lines.push(
      `WORKING DIRECTORY: your file/shell/search tools operate relative to \`${cwd}\`. Use paths relative to it.`
    )
  }
  return lines.join('\n\n')
}

function buildTaskPrompt(spec: SubAgentSpec, upstreamContext = ''): string {
  const parts = [`TASK: ${spec.task.trim()}`]
  if (spec.goal?.trim()) parts.push(`GOAL: ${spec.goal.trim()}`)
  if (spec.constraints && spec.constraints.length > 0) {
    parts.push(`CONSTRAINTS:\n${spec.constraints.map((c) => `- ${c}`).join('\n')}`)
  }
  if (spec.context?.trim()) parts.push(`CONTEXT:\n${spec.context.trim()}`)
  if (upstreamContext.trim()) parts.push(upstreamContext.trim())
  parts.push('Complete this task now, then summarize what you did. Save any reusable output (a spec, plan, or result) with write_artifact so dependent agents can use it.')
  return parts.join('\n\n')
}

/**
 * Find every node id that participates in a `dependsOn` cycle, via standard
 * three-color (white/gray/black) DFS. A back edge to a GRAY (on-path) ancestor
 * closes a cycle; every node on the current path from that ancestor down to the
 * current node is a member and is recorded. Self-deps (`d === node.id`) and
 * unknown ids (`!byId.has(d)`) are NOT cycle edges — they are handled by the
 * validation just above the call site — so they are skipped here. Pure: no
 * side effects, no logging. Returns ids in deterministic declaration order,
 * without duplicates (spawned ids are unique).
 */
function findDependencyCycles(nodes: SubAgentNode[], byId: Map<string, SubAgentNode>): string[] {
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
      // Only follow edges to a known, distinct node — self/unknown deps are not
      // cycle edges here (they are reported separately by the caller).
      if (dep === id || !byId.has(dep)) continue
      const c = color.get(dep) ?? WHITE
      if (c === GRAY) {
        // Back edge: the current path from `dep` to `id` is a cycle — record all.
        const from = stack.indexOf(dep)
        if (from >= 0) {
          for (let i = from; i < stack.length; i++) {
            const member = stack[i]
            if (member !== undefined) onCycle.add(member)
          }
        }
      } else if (c === WHITE) {
        visit(dep)
      }
    }
    stack.pop()
    color.set(id, BLACK)
  }

  for (const node of nodes) {
    if ((color.get(node.id) ?? WHITE) === WHITE) visit(node.id)
  }
  return nodes.map((n) => n.id).filter((id) => onCycle.has(id))
}

/**
 * Deterministic supervisor pass (no LLM): flag failures and file-edit conflicts
 * (the same file touched by more than one subagent) so the parent can verify
 * they didn't clobber each other. Returns a list of human-readable warnings.
 */
function supervise(results: SubAgentResult[]): string[] {
  const warnings: string[] = []
  const failed = results.filter((r) => r.status === 'failed')
  if (failed.length > 0) {
    warnings.push(`${failed.length} subagent(s) failed: ${failed.map((f) => f.title).join('; ')}`)
  }
  const fileToRoles = new Map<string, Set<string>>()
  for (const r of results) {
    for (const f of r.filesTouched) {
      const key = base(f)
      if (!fileToRoles.has(key)) fileToRoles.set(key, new Set())
      fileToRoles.get(key)!.add(r.role)
    }
  }
  for (const [file, roles] of fileToRoles) {
    if (roles.size > 1) {
      warnings.push(`"${file}" was edited by multiple subagents (${[...roles].join(', ')}) — verify they didn't clobber each other.`)
    }
  }
  return warnings
}

function renderAggregate(results: SubAgentResult[], warnings: string[], artifacts: { name: string; version: number }[]): string {
  const ok = results.filter((r) => r.status === 'completed').length
  const failed = results.length - ok
  const header = `Dispatched ${results.length} subagent${results.length === 1 ? '' : 's'} — ${ok} completed, ${failed} failed.`
  const lines = results.map((r) => {
    const icon = r.status === 'completed' ? '✔' : '✘'
    const files = r.filesTouched.length ? ` (files: ${r.filesTouched.slice(0, 6).map(base).join(', ')})` : ''
    const body = r.status === 'completed' ? r.summary : `FAILED: ${r.error ?? 'unknown error'}`
    return `- ${icon} [${r.role}] ${r.title} — ${truncate(body, 500)}${files}`
  })
  const out = [header, ...lines]
  if (artifacts.length > 0) {
    out.push(`Shared artifacts (read with read_artifact): ${artifacts.map((a) => `${a.name} (v${a.version})`).join(', ')}.`)
  }
  if (warnings.length > 0) {
    out.push(`SUPERVISOR — review before continuing:\n${warnings.map((w) => `- ⚠ ${w}`).join('\n')}`)
  }
  return out.join('\n')
}

function isTransient(text: string): boolean {
  return /timed out|timeout| ECONN|ETIMEDOUT|network|socket hang up|429|rate.?limit|temporarily/i.test(text || '')
}

/** Sentinel marking a tool-call whose argument JSON failed to parse. */
const PARSE_ERROR_KEY = '__parseError'

function parseInput(json: string): Record<string, unknown> {
  if (!json.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    // Malformed JSON → flag rather than running the tool with empty args.
    return { [PARSE_ERROR_KEY]: true }
  }
}

function describeCall(name: string, input: Record<string, unknown>): string {
  const target = typeof input.path === 'string' ? input.path : typeof input.query === 'string' ? input.query : typeof input.command === 'string' ? input.command : ''
  const label = name.replace(/_/g, ' ')
  return target ? `${label}: ${truncate(String(target), 80)}` : label
}

function compact(text: string): string {
  // Redact secret-shaped substrings (API keys, tokens, JWTs, credential-URLs)
  // BEFORE truncating — a subagent's read_file/run_command output can surface
  // a real secret from a .env or shell env var, and that text flows straight
  // into `messages`/the aggregated summary the parent model reads and may
  // re-transmit via messaging tools. This is the last, DEFENSE-IN-DEPTH choke
  // point for every tool result a subagent produces.
  text = redactSecretsInText(text)
  const MAX = 4000
  return text && text.length > MAX ? `${text.slice(0, MAX)}\n… [truncated]` : text
}

function deriveTitle(task: string): string {
  const t = (task || '').trim().replace(/\s+/g, ' ')
  return t.length > 64 ? `${t.slice(0, 61)}…` : t || 'Subtask'
}

function base(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function truncate(s: string, max: number): string {
  const clean = (s || '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** Bound a per-parent-task counter Map by evicting the oldest entries (Map keys
 *  iterate in insertion order) once it exceeds `max`. Entries are tiny ints, but
 *  neither counter is deleted on task completion, so a ceiling is defense-in-depth. */
function pruneCounterMap(map: Map<string, number>, max: number): void {
  if (map.size <= max) return
  const excess = map.size - max
  let i = 0
  for (const key of map.keys()) {
    if (i++ >= excess) break
    map.delete(key)
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
