import type { AgentEvent, ChatMessage, SubAgentStatus, ToolResultPayload, WorkspaceId } from '@shared/types'
import { createLogger } from '@shared/logger'
import { redactSecretsInText } from '../security/EnvScrubber'
import { reportError, report } from '../core/ErrorReporter'
import { withCorrelation } from '../core/correlation'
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
  ProviderUsage,
  SubAgentPersistence,
  SubAgentSpec,
  SubAgentRunResult,
  ToolResult
} from '../contracts'
import type { ToolDefinition } from './types'
import type { SubAgentModelContext } from './subAgentModelSelect'
import { type SubAgentNode, depState, failedDependency, unknownDeps, findDependencyCycles } from './orchestration/dag'
import { type SubAgentResult, supervise, renderAggregate } from './orchestration/subAgentReport'
import { buildSystemPrompt, buildTaskPrompt, deriveTitle } from './orchestration/subAgentBrief'

const log = createLogger('subagent')

/** Tool names hidden from a subagent — spawning from within a subagent would
 *  recurse (a swarm launching a swarm). */
const SPAWN_TOOL_NAMES = new Set(['spawn_subagents', 'spawn_subagent', 'run_swarm'])
/** Default bounded parallelism (multi-agent-patterns caps a supervisor at 3–5
 *  workers). Overridden live by `limits.subAgentMaxParallel`. */
const MAX_PARALLEL = 4
/** Default per-subagent step ceiling; focused subtasks finish well under it. */
const MAX_SUB_STEPS = 60
/** Transient-tool-failure retries before the error is handed to the model. */
const TOOL_RETRIES = 2
/** How long a blocked subagent waits for user guidance before giving up. */
const INTERVENTION_TIMEOUT_MS = 10 * 60_000
/** Cumulative subagent budget per PARENT TASK across every spawn call it makes
 *  — the backstop against a long ReAct loop fanning out without bound. */
const MAX_SUBAGENTS_PER_TASK = 40
/** Re-dispatch budget per failed node in the post-batch audit. Small on
 *  purpose: a node that fails a fresh attempt is escalated, not retried forever. */
const SUBAGENT_RETRY_CAP = 1

/** Hooks so a BLOCKED subagent (awaiting guidance) frees its concurrency slot
 *  for peers instead of freezing the whole wave. */
interface RunHooks {
  onBlock?: () => void
  onUnblock?: () => void
}

/**
 * Lazy access to the shared memory ecosystem so a subagent draws on the SAME
 * durable context the parent does — owner identity, the knowledge graph, and
 * episodic recall — scoped to its task. Getters because these services are
 * constructed after the SubAgentService.
 */
export interface SubAgentMemory {
  identity?: () => IIdentityService | null | undefined
  knowledge?: () => IKnowledgeService | null | undefined
  episodes?: () => IEpisodeService | null | undefined
  marketplace?: () => IMarketplaceService | null | undefined
}

interface DestructiveAware {
  /** `input` is optional: pass it so a tool whose danger depends on its
   *  arguments is classified per call rather than by its static default. */
  isDestructive(name: string, input?: Record<string, unknown>): boolean
  approvalReason?(name: string, input: Record<string, unknown>): string | undefined
}
function isDestructiveAware(reg: unknown): reg is DestructiveAware {
  return typeof reg === 'object' && reg !== null && typeof (reg as { isDestructive?: unknown }).isDestructive === 'function'
}

interface PendingCall { id: string; name: string; inputJson: string }

/** Per-subagent loop guard: trips when the same tool+args repeat 3× in a row so
 *  a stuck subagent breaks out instead of burning its whole step budget. */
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

/**
 * Runs subagents for the parent orchestrator. Each subagent gets an ISOLATED
 * context (its own system prompt + task brief — never the parent's history), a
 * RESTRICTED tool set (no spawning → no recursion), bounded-parallel execution
 * scheduled over a dependency DAG, and full error recovery:
 *   • transient tool errors retry, then hand the error to the model to adapt;
 *   • a provider/turn failure parks the subagent `blocked` for user guidance
 *     (or a timeout) instead of crashing the parent;
 *   • the user can steer a running subagent at any step boundary.
 * A dependent never runs on a FAILED upstream (validation checkpoint). All
 * progress streams as `subagent` events. Never throws.
 */
export class SubAgentService implements ISubAgentService {
  /** subAgentId → resolver for a blocked subagent awaiting guidance. */
  private readonly blocked = new Map<string, (guidance: string | null) => void>()
  /** subAgentId → queued guidance to inject at the next step boundary. */
  private readonly guidance = new Map<string, string[]>()
  /** parentTaskId → total subagents spawned so far (across every batch). */
  private readonly spawnCounts = new Map<string, number>()
  /**
   * parentTaskId → the ROOT task's artifact/blackboard scope (Wave 3.6).
   *
   * Subagents used to publish artifacts under the bare `workspace`, while the
   * parent Orchestrator reads and writes under its `memoryKey`. Those are the
   * same string only when the task runs in the workspace's default lane. In any
   * other lane — `assistant#voice`, `whatsapp#<jid>`, a session-scoped key — the
   * parent could NOT read the artifacts its own subagents had just written, so
   * the hand-off surface silently returned nothing and the work was redone.
   *
   * Kept as per-task state rather than threaded through `schedule → runOne →
   * runOneScoped → executeTool`, matching how `spawnCounts`/`tokenCounts`
   * already carry per-parent-task facts, and pruned the same way.
   */
  private readonly rootScopes = new Map<string, string>()
  /** parentTaskId → cumulative subagent tokens (input+output) spent so far. */
  private readonly tokenCounts = new Map<string, number>()
  /** Structured results of the most recent batch, consumed by spawnBatchDetailed. */
  private lastResults: SubAgentRunResult[] = []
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
    /** Live operational limits from settings (falls back to the defaults). */
    private readonly getLimits?: () => {
      subAgentMaxParallel: number
      subAgentMaxSteps: number
      subAgentInterventionMs: number
      subAgentTokenBudget: number
    },
    /** Per-subagent provider overrides (model tier + reasoning effort),
     *  auto-selected per subtask by the composition root. Omitted → main model. */
    private readonly getModelOpts?: (ctx?: SubAgentModelContext) => ProviderCallOptions,
    /** Persist each settled result keyed by the parent task id. Undefined (no
     *  db) → a no-op; the batch behaves exactly as before. */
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
    signal: AbortSignal,
    rootScope?: string
  ): Promise<string> {
    const valid = (specs ?? []).filter((s) => s && typeof s.task === 'string' && s.task.trim())
    if (valid.length === 0) return 'No subagents to spawn — provide at least one { role, task }.'
    // Remember the parent's own scope so this batch's artifacts land where the
    // parent reads them (Wave 3.6). Recorded before any subagent runs.
    if (rootScope && rootScope.trim()) this.rootScopes.set(parentTaskId, rootScope.trim())

    // Refuse further spawns once the cumulative per-parent-task total is reached.
    const spawnedSoFar = this.spawnCounts.get(parentTaskId) ?? 0
    if (spawnedSoFar >= MAX_SUBAGENTS_PER_TASK) {
      return (
        `Refused: this task has already spawned ${spawnedSoFar} subagents, reaching the per-task limit ` +
        `(${MAX_SUBAGENTS_PER_TASK}). Consolidate remaining work into fewer, larger subagent tasks.`
      )
    }
    const allowed = Math.max(0, MAX_SUBAGENTS_PER_TASK - spawnedSoFar)
    const truncatedCount = valid.length - Math.min(valid.length, allowed)
    const capped = valid.slice(0, allowed)
    this.bumpSpawnCount(parentTaskId, capped.length)

    // Assign stable, unique ids so dependencies resolve into a DAG.
    const used = new Set<string>()
    const nodes: SubAgentNode[] = capped.map((s, i) => {
      let id = (s.id && s.id.trim()) || `a${i + 1}`
      while (used.has(id)) id = `${id}_${i}`
      used.add(id)
      return { ...s, id }
    })

    const results = await this.schedule(parentTaskId, workspace, nodes, signal)
    await this.auditFailedBatch(parentTaskId, workspace, nodes, results, signal)
    this.persistResults(parentTaskId, results)

    const warnings = supervise(results)
    this.emitSupervisor(parentTaskId, workspace, results, warnings)

    // List the artifacts under the SAME scope the subagents just wrote to,
    // otherwise the aggregate handed back to the parent omits their output.
    const artifactScope = this.rootScopes.get(parentTaskId) ?? workspace
    let out = renderAggregate(results, warnings, this.artifacts?.list(artifactScope, 50) ?? [])
    if (truncatedCount > 0) {
      out += `\n\nNOTE: ${truncatedCount} requested subagent(s) were NOT run — this task reached its ` +
        `per-task subagent limit (${MAX_SUBAGENTS_PER_TASK}).`
    }
    this.lastResults = results.map((r) => ({
      id: r.id,
      status: r.status,
      summary: r.summary,
      filesTouched: r.filesTouched,
      ...(r.error ? { error: r.error } : {})
    }))
    return out
  }

  async spawnBatchDetailed(
    parentTaskId: string,
    workspace: WorkspaceId,
    specs: SubAgentSpec[],
    signal: AbortSignal,
    rootScope?: string
  ): Promise<{ text: string; results: SubAgentRunResult[] }> {
    const text = await this.spawnBatch(parentTaskId, workspace, specs, signal, rootScope)
    return { text, results: this.lastResults }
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
    if (q) { q.push(guidance); return true }
    return false // unknown / finished subagent
  }

  // ── scheduling ────────────────────────────────────────────────────────────
  /** Add `n` to a parent's spawn counter, keeping it most-recently-used so the
   *  size-bound prune never evicts a live, actively-spawning parent. */
  private bumpSpawnCount(parentTaskId: string, n: number): void {
    const cur = this.spawnCounts.get(parentTaskId) ?? 0
    this.spawnCounts.delete(parentTaskId)
    this.spawnCounts.set(parentTaskId, cur + n)
    pruneCounterMap(this.spawnCounts, MAX_TRACKED_TASKS)
    pruneCounterMap(this.tokenCounts, MAX_TRACKED_TASKS)
    pruneCounterMap(this.rootScopes, MAX_TRACKED_TASKS)
  }

  /**
   * Run the DAG with a rolling dispatcher: keep up to `maxParallel` non-blocked
   * subagents in flight; the instant one settles (or a peer blocks and frees its
   * slot), dispatch the next node whose dependencies have all COMPLETED. Unknown
   * deps and cycles fail closed up front; a node whose dependency FAILED is
   * skipped (never run on a failed upstream).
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
    let blocked = 0 // parked awaiting guidance; don't count against the cap
    const statusOf = (id: string): 'completed' | 'failed' | undefined => done.get(id)?.status

    const failNode = (id: string, error: string): void => {
      const node = byId.get(id)
      if (!node) return
      const role = node.role || 'Assistant'
      const title = deriveTitle(node.task)
      done.set(id, { id, subAgentId: id, role, title, status: 'failed', summary: `Not run: ${error}`, filesTouched: [], error })
      remaining.delete(id)
      this.emit(parentTaskId, workspace, id, role, title, 'failed', { error, detail: `Not run: ${error}` })
    }

    // Fail closed on structural errors — running dependents without their
    // upstream context is the exact corruption dependsOn exists to prevent.
    for (const node of nodes) {
      const unknown = unknownDeps(node, byId)
      if (unknown.length > 0) {
        failNode(node.id, `unknown dependency id(s): ${unknown.join(', ')} — declared dependencies must match spawned agent ids.`)
      }
    }
    for (const id of findDependencyCycles(nodes, byId)) {
      if (!done.has(id)) failNode(id, 'dependency cycle detected — restructure dependsOn so it forms a DAG.')
    }

    return new Promise<SubAgentResult[]>((resolveAll) => {
      const finalize = (): SubAgentResult[] =>
        nodes.map(
          (n) =>
            done.get(n.id) ?? {
              id: n.id, subAgentId: n.id, role: n.role || 'Assistant', title: deriveTitle(n.task),
              status: 'failed' as const, summary: 'Not run (parent task cancelled).', filesTouched: [], error: 'cancelled'
            }
        )

      const pump = (): void => {
        // Validation checkpoint: cascade-fail any node whose dependency failed,
        // so a failure never propagates into a dependent's context.
        let cascaded = true
        while (cascaded) {
          cascaded = false
          for (const id of [...remaining]) {
            if (inFlight.has(id)) continue
            const dep = failedDependency(byId.get(id)!, byId, statusOf)
            if (dep) { failNode(id, `skipped: dependency "${dep}" failed.`); cascaded = true }
          }
        }

        if (remaining.size === 0 && inFlight.size === 0) { resolveAll(finalize()); return }

        while (inFlight.size - blocked < this.maxParallel) {
          const ready = [...remaining].filter((id) => !inFlight.has(id) && depState(byId.get(id)!, byId, statusOf) === 'ready')
          if (ready.length === 0) {
            // No runnable work and nothing in flight → unschedulable residue
            // (should be impossible after validation + cascade-fail).
            if (inFlight.size === 0 && remaining.size > 0) {
              for (const id of [...remaining]) failNode(id, 'unschedulable: its dependencies never became runnable.')
              resolveAll(finalize())
              return
            }
            break
          }
          const id = ready[0]!
          inFlight.add(id)
          const node = byId.get(id)!
          const hooks: RunHooks = {
            onBlock: () => { blocked++; pump() },
            onUnblock: () => { blocked = Math.max(0, blocked - 1) }
          }
          void this.runOne(parentTaskId, workspace, node, signal, this.upstreamContext(node, byId, done, workspace), hooks)
            .then((res) => { done.set(id, res); inFlight.delete(id); remaining.delete(id); pump() })
            .catch((err) => {
              done.set(id, {
                id, subAgentId: id, role: node.role || 'Assistant', title: deriveTitle(node.task),
                status: 'failed', summary: 'Subagent crashed.', filesTouched: [], error: errorMessage(err)
              })
              inFlight.delete(id); remaining.delete(id); pump()
            })
        }
      }
      pump()
    })
  }

  /**
   * Audit a settled batch and act on failures. A failed node is RE-DISPATCHED
   * only when every declared dependency has now COMPLETED (so cycles, unknown
   * deps, and failed-upstream skips are never retried) for up to
   * {@link SUBAGENT_RETRY_CAP} rounds. Retries respect the same per-task spawn
   * and token ceilings as the initial dispatch. If any node is STILL failed,
   * escalate loudly via the error contract. No-op when nothing failed. Mutates
   * `results` in place; never throws.
   */
  private async auditFailedBatch(
    parentTaskId: string,
    workspace: WorkspaceId,
    nodes: SubAgentNode[],
    results: SubAgentResult[],
    signal: AbortSignal
  ): Promise<void> {
    if (!results.some((r) => r.status === 'failed')) return

    for (let round = 0; round < SUBAGENT_RETRY_CAP; round++) {
      if (signal.aborted || this.tokenBudgetExceeded(parentTaskId)) break

      const statusById = new Map(results.map((r) => [r.id, r.status]))
      const recoverable = nodes.filter(
        (n) =>
          statusById.get(n.id) === 'failed' &&
          (n.dependsOn ?? []).filter((d) => d !== n.id).every((d) => statusById.get(d) === 'completed')
      )
      if (recoverable.length === 0) break

      const spawnedSoFar = this.spawnCounts.get(parentTaskId) ?? 0
      const remaining = Math.max(0, MAX_SUBAGENTS_PER_TASK - spawnedSoFar)
      if (remaining === 0) break
      const retryNodes = recoverable.slice(0, remaining)
      this.bumpSpawnCount(parentTaskId, retryNodes.length)

      // Deps are all satisfied, so drop the (completed) edges and re-run standalone.
      const retryIds = new Set(retryNodes.map((n) => n.id))
      const scheduled: SubAgentNode[] = retryNodes.map((n) => ({
        ...n,
        dependsOn: (n.dependsOn ?? []).filter((d) => retryIds.has(d))
      }))
      const retried = await this.schedule(parentTaskId, workspace, scheduled, signal)
      for (const rr of retried) {
        const idx = results.findIndex((r) => r.id === rr.id)
        if (idx >= 0) results[idx] = rr
      }
    }

    const stillFailed = results.filter((r) => r.status === 'failed')
    if (stillFailed.length > 0) {
      const detail = stillFailed.map((r) => `${r.id} [${r.role}]: ${r.error ?? 'unknown error'}`).join('; ')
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

  /** Context a dependent inherits: upstream summaries + shared artifact names. */
  private upstreamContext(
    node: SubAgentNode,
    byId: Map<string, SubAgentNode>,
    done: Map<string, SubAgentResult>,
    workspace: WorkspaceId
  ): string {
    const parts: string[] = []
    const upstream = (node.dependsOn ?? [])
      .filter((d) => byId.has(d))
      .map((d) => done.get(d))
      .filter((r): r is SubAgentResult => Boolean(r))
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
      parts.push(`SHARED ARTIFACTS you can read with read_artifact(name): ${arts.map((a) => `"${a.name}"`).join(', ')}.`)
    }
    return parts.join('\n\n')
  }

  // ── one subagent ────────────────────────────────────────────────────────────
  private runOne(
    parentTaskId: string,
    workspace: WorkspaceId,
    node: SubAgentNode,
    parentSignal: AbortSignal,
    upstreamContext = '',
    hooks: RunHooks = {}
  ): Promise<SubAgentResult> {
    const subAgentId = `sa_${(++this.idSeq).toString(36)}_${Date.now().toString(36)}`
    // Refine the parent turn's correlation scope with this sub-agent's id. With
    // `subAgentMaxParallel` (4 by default) running at once against the same
    // provider/tool/memory services, their log lines interleave — and this is
    // the ONLY thing that makes them separable. It is what turns "a sub-agent's
    // result was lost" into "sub-agent sa_3's result was lost, on task 8f2c1a04".
    return withCorrelation({ taskId: parentTaskId, workspace, subAgentId }, () =>
      this.runOneScoped(parentTaskId, workspace, node, parentSignal, upstreamContext, hooks, subAgentId)
    )
  }

  /** The sub-agent body. Always entered through {@link runOne}, which owns the
   *  id and the correlation scope. */
  private async runOneScoped(
    parentTaskId: string,
    workspace: WorkspaceId,
    node: SubAgentNode,
    parentSignal: AbortSignal,
    upstreamContext: string,
    hooks: RunHooks,
    subAgentId: string
  ): Promise<SubAgentResult> {
    const loop = new SubLoopDetector()
    const role = (node.role || 'Assistant').trim()
    const title = deriveTitle(node.task)
    const modelCtx: SubAgentModelContext = { role, task: node.task, ...(node.context ? { context: node.context } : {}) }
    this.guidance.set(subAgentId, [])
    this.emit(parentTaskId, workspace, subAgentId, role, title, 'spawned', { detail: 'Starting…' })

    const startedAt = Date.now()
    const toolsUsed = new Set<string>()
    const errors: { tool: string; message: string }[] = []
    const filesTouched: string[] = []
    let steps = 0
    let subTokens = 0

    // Stamp the node id, record the episode once, and resolve at the single
    // terminal point.
    const fin = (status: 'completed' | 'failed', error?: string, summary?: string): SubAgentResult => {
      log.info(`subagent "${title}" ${status}: ${steps} steps, ~${subTokens} tokens, ${((Date.now() - startedAt) / 1000).toFixed(1)}s`)
      this.recordEpisode(parentTaskId, workspace, node, status, startedAt, steps, [...toolsUsed], filesTouched, errors, error)
      return this.finish(parentTaskId, workspace, node.id, subAgentId, role, title, status, filesTouched, error, summary)
    }

    try {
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
        if (this.tokenBudgetExceeded(parentTaskId)) {
          return fin('failed', 'subagent token budget exhausted before the task finished.', 'Stopped: the task\u2019s subagent token budget was exhausted.')
        }
        steps++
        this.drainGuidance(subAgentId, messages)

        let turn: { text: string; reasoning: string; toolCalls: PendingCall[]; usage: { input: number; output: number } }
        try {
          turn = await this.streamTurn(
            messages,
            toolDefs,
            parentSignal,
            (msg) => this.emit(parentTaskId, workspace, subAgentId, role, title, 'working', { detail: msg }),
            modelCtx,
            (u) => this.emitUsage(parentTaskId, workspace, u)
          )
        } catch (err) {
          errors.push({ tool: '', message: errorMessage(err) })
          const guidance = await this.recover(parentTaskId, workspace, subAgentId, role, title, errorMessage(err), parentSignal, hooks)
          if (guidance === null) return fin('failed', errorMessage(err))
          messages.push({ role: 'user', content: `[user guidance after a failure] ${guidance}` })
          continue
        }
        subTokens += turn.usage.input + turn.usage.output
        this.addTokens(parentTaskId, turn.usage.input + turn.usage.output)

        const calls = turn.toolCalls.map((c) => ({ id: c.id, name: c.name, input: parseInput(c.inputJson) }))
        messages.push({
          role: 'assistant',
          content: turn.text,
          toolUses: calls.length ? calls : undefined,
          // Replay reasoning on the next tool turn (proxy-fronted thinking models).
          ...(turn.reasoning ? { reasoning: turn.reasoning } : {})
        })

        if (calls.length === 0) {
          this.emit(parentTaskId, workspace, subAgentId, role, title, 'working', { detail: 'Finishing…' })
          return fin('completed', undefined, turn.text.trim() || 'Completed with no summary.')
        }

        const toolResults: ToolResultPayload[] = []
        for (const call of calls) {
          if (parentSignal.aborted) return fin('failed', 'Parent task cancelled.')
          toolsUsed.add(call.name)
          if (loop.record(call.name, JSON.stringify(call.input))) {
            errors.push({ tool: call.name, message: 'loop detected' })
            toolResults.push({ toolUseId: call.id, content: `Tool ${call.name}: repeated with identical arguments 3× — breaking the loop. Try a different approach.`, isError: true })
            continue
          }
          // Only count a file "touched" for destructive (write/edit) tools —
          // read-only tools taking a `path` would produce bogus conflicts.
          const isWrite = isDestructiveAware(this.tools) && this.tools.isDestructive(call.name, call.input)
          const path = typeof call.input.path === 'string' ? call.input.path.trim() : ''
          if (isWrite && path && !filesTouched.includes(path)) filesTouched.push(path)
          this.emit(parentTaskId, workspace, subAgentId, role, title, 'working', { toolName: call.name, detail: describeCall(call.name, call.input) })
          const result = await this.executeTool(parentTaskId, workspace, subAgentId, call, parentSignal)
          if (result.isError) errors.push({ tool: call.name, message: result.text })
          toolResults.push({
            toolUseId: call.id,
            content: compact(result.text),
            isError: result.isError,
            ...(result.images?.length ? { images: result.images } : {})
          })
        }
        messages.push({ role: 'user', content: '', toolResults })
      }

      // Hit the step ceiling unfinished — a failure, not a silent "completed".
      return fin('failed', 'step limit reached before finishing.', 'Reached the step limit before finishing; partial progress only.')
    } catch (err) {
      log.error('subagent crashed', subAgentId, err)
      return fin('failed', errorMessage(err))
    } finally {
      this.guidance.delete(subAgentId)
      this.blocked.delete(subAgentId)
    }
  }

  /** Stream one assistant turn (text + tool calls + usage) from the provider,
   *  on the auto-selected subagent model tier. */
  private async streamTurn(
    messages: ChatMessage[],
    toolDefs: ToolDefinition[],
    signal: AbortSignal,
    onNotice?: (msg: string) => void,
    modelCtx?: SubAgentModelContext,
    /** Forward each provider usage report so the caller (which knows the parent
     *  task) can surface it. Subagent spend was previously counted toward the
     *  budget but never EMITTED, so it was invisible in cost reporting even
     *  though a swarm is where most tokens go (Wave 3.7). */
    onUsage?: (usage: ProviderUsage) => void
  ): Promise<{ text: string; reasoning: string; toolCalls: PendingCall[]; usage: { input: number; output: number } }> {
    const pending: PendingCall[] = []
    let text = ''
    // Accumulate reasoning for replay on the assistant turn (see caller): keeps
    // extended-thinking models working with tools behind an OpenAI→Anthropic proxy.
    let reasoning = ''
    const usage = { input: 0, output: 0 }
    const opts = this.getModelOpts?.(modelCtx)
    for await (const ev of this.provider.stream(messages, toolDefs, signal, opts)) {
      if (signal.aborted) break
      if (ev.type === 'text' && ev.text) text += ev.text
      else if (ev.type === 'reasoning' && ev.text) reasoning += ev.text
      else if (ev.type === 'tool_use') pending.push({ id: ev.toolId ?? `t${pending.length}`, name: ev.toolName ?? '', inputJson: '' })
      else if (ev.type === 'tool_input') {
        // Route by id like the parent loop does (Wave 3.2) — a sub-agent runs the
        // same providers, so it had the same parallel-tool-call contamination.
        const cur = ev.toolId
          ? (pending.find((p) => p.id === ev.toolId) ?? pending[pending.length - 1])
          : pending[pending.length - 1]
        if (cur && ev.inputJson) cur.inputJson += ev.inputJson
      } else if (ev.type === 'usage' && ev.usage) {
        usage.input += ev.usage.inputTokens ?? 0
        usage.output += ev.usage.outputTokens ?? 0
        onUsage?.(ev.usage)
      } else if (ev.type === 'notice') {
        if (ev.message && onNotice) onNotice(ev.message)
      } else if (ev.type === 'error') {
        throw new Error(ev.message ?? 'provider stream error')
      }
    }
    return { text, reasoning, toolCalls: pending, usage }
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
    if (call.input[PARSE_ERROR_KEY]) {
      return { text: `Tool ${call.name}: arguments were not valid JSON. Re-issue the call with a well-formed JSON object.`, isError: true }
    }
    // Strip model-supplied `__`-keys, then inject the trusted scope/producer so
    // artifact/identity tools isolate per conversation and attribute writes.
    const modelInput: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(call.input)) if (!k.startsWith('__')) modelInput[k] = v
    // `__scope` is the ROOT task's scope when the caller supplied one, so a
    // subagent writes artifacts where its parent will actually look for them
    // (Wave 3.6). Falls back to the workspace, which is correct for the swarm
    // (its root IS the workspace) and preserves the old behaviour otherwise.
    const input = {
      ...modelInput,
      __scope: this.rootScopes.get(parentTaskId) ?? workspace,
      __workspace: workspace,
      __subAgentId: subAgentId
    }

    if (this.approval) {
      const destructive = isDestructiveAware(this.tools) && this.tools.isDestructive(call.name, input)
      const reason = isDestructiveAware(this.tools) ? this.tools.approvalReason?.(call.name, input) : undefined
      const shown: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(input)) if (!k.startsWith('__')) shown[k] = v
      const approved = await this.approval.request(
        { taskId: parentTaskId, toolId: `${subAgentId}:${call.id}`, toolName: call.name, workspace, destructive, toolInput: shown, ...(reason ? { reason } : {}) },
        signal
      )
      if (!approved) return { text: `Tool ${call.name} was cancelled by the user. Do not retry it; continue without it.`, isError: true }
    }

    let last: ToolResult = { text: `Tool ${call.name} did not run`, isError: true }
    for (let attempt = 0; attempt <= TOOL_RETRIES; attempt++) {
      if (signal.aborted) return { text: `Tool ${call.name} aborted`, isError: true }
      last = await this.tools.execute(call.name, input, signal)
      if (!last.isError) return last
      if (!isTransient(last.text)) return last // hand logical errors to the model to adapt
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
    const queued = this.guidance.get(subAgentId)
    if (queued && queued.length > 0) return Promise.resolve(queued.shift() as string)

    this.emit(parentTaskId, workspace, subAgentId, role, title, 'blocked', {
      error,
      detail: 'Hit an error — waiting for your guidance (or it will stop).'
    })
    // Free the scheduler slot while blocked so peers keep running.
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
    messages.push({ role: 'user', content: `[user guidance] ${q.splice(0, q.length).join('\n')}` })
  }

  private subAgentTools(workspace: WorkspaceId): ToolDefinition[] {
    return (this.tools.listFor(workspace) as ToolDefinition[]).filter((d) => !SPAWN_TOOL_NAMES.has(d.function?.name ?? ''))
  }

  /**
   * Build the subagent's slice of the shared memory ecosystem, scoped to its
   * task: owner identity, knowledge-graph recall, past experience, and enabled
   * skills. Best-effort — any failure yields less context, never a crash.
   */
  private buildMemoryContext(workspace: WorkspaceId, task: string): string {
    const parts: string[] = []
    const add = (label: string, fn: () => string | undefined | null): void => {
      try {
        const v = fn()
        if (v) parts.push(v)
      } catch (err) {
        // Best-effort by design — but a sub-agent silently running with NO
        // identity/knowledge/experience context produces plausible, badly-informed
        // work, which is worse than a visible failure. Counted, not toasted.
        report({
          code: 'subagent.context_unavailable',
          source: 'agent',
          severity: 'warning',
          userMessage: `A sub-agent ran without its ${label} context.`,
          error: err,
          recoverable: true,
          notify: false
        })
      }
    }
    add('identity', () => this.mem?.identity?.()?.contextFor(workspace, workspace))
    add('knowledge', () => this.mem?.knowledge?.()?.contextFor(workspace, workspace, task))
    add('experience', () => this.mem?.episodes?.()?.experienceFor(workspace, workspace, task))
    // Pass the subagent's TASK as the relevance prompt, so it gets the skills that
    // matter for its own work rather than the parent's. Previously this received
    // no prompt at all and the returned text was subject to NO token budgeting —
    // now it is a bounded index block by construction.
    add('skill', () => this.mem?.marketplace?.()?.skillContextFor(workspace, task))
    return parts.join('\n\n')
  }

  /** Record a subagent run as an episode so the ecosystem learns from it.
   *  Attributed to the parent's session. Best-effort + off the loop. */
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
      report({
        code: 'subagent.episode_record_failed',
        source: 'agent',
        severity: 'warning',
        userMessage: "A sub-agent's outcome could not be recorded in the experience log.",
        error: err,
        recoverable: true,
        notify: false
      })
    }
  }

  /** Persist each settled result keyed by the parent task id (best-effort). */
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
        // THE named defect: a sub-agent's result is lost, and at debug level the
        // only trace was a console line nobody saw without CODEXA_DEBUG. The
        // parent still holds the result in memory, so this is not user-blocking —
        // but the row the Swarm view and every later join read is gone.
        report({
          code: 'subagent.result_persist_failed',
          source: 'agent',
          severity: 'warning',
          userMessage: `The result of sub-agent "${r.title}" could not be saved.`,
          error: err,
          recoverable: false,
          notify: false
        })
      }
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
  private emitSupervisor(parentTaskId: string, workspace: WorkspaceId, results: SubAgentResult[], warnings: string[]): void {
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

  /**
   * Surface one subagent turn's token usage (Wave 3.7).
   *
   * Attributed to the PARENT task, which is the correct ledger: a subagent has no
   * independent budget or cost view, its spend is the parent's. Mirrors the
   * orchestrator's own `usage` emit field-for-field — including the
   * provider-conditional dimensions — so a consumer needs no special case for
   * subagent spend, which previously counted against the budget but was never
   * reported at all.
   */
  private emitUsage(taskId: string, workspace: WorkspaceId, usage: ProviderUsage): void {
    const ev: AgentEvent = {
      type: 'usage',
      taskId,
      workspace,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(typeof usage.costUsd === 'number' ? { costUsd: usage.costUsd } : {}),
      ...(usage.model ? { model: usage.model } : {}),
      ...(typeof usage.latencyMs === 'number' ? { latencyMs: usage.latencyMs } : {}),
      ...(typeof usage.cachedTokens === 'number' ? { cachedTokens: usage.cachedTokens } : {}),
      ...(typeof usage.reasoningTokens === 'number' ? { reasoningTokens: usage.reasoningTokens } : {})
    }
    this.bus.emit('agent:event', ev)
  }

  /**
   * The working directory advertised to a sub-agent's system prompt.
   *
   * `''` is a deliberate fallback, not a corrupt one: `buildSystemPrompt` OMITS
   * the WORKING DIRECTORY note entirely when cwd is falsy, so the sub-agent is
   * left uninformed rather than misinformed (naming a directory its tools do not
   * actually resolve against would be worse). What was wrong is that the failure
   * itself vanished into a bindless catch — every sub-agent in the run silently
   * lost its path guidance with nothing recorded anywhere.
   */
  private safeCwd(): string {
    try {
      return this.getCwd()
    } catch (err) {
      report({
        code: 'subagent.cwd_unavailable',
        source: 'agent',
        severity: 'warning',
        userMessage: 'A sub-agent could not be told its working directory.',
        error: err,
        recoverable: true,
        notify: false
      })
      return ''
    }
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────
/** Ceiling on tracked parent-task counters (tiny ints; bound for hygiene). */
const MAX_TRACKED_TASKS = 2_000
/** Sentinel marking a tool-call whose argument JSON failed to parse. */
const PARSE_ERROR_KEY = '__parseError'

function parseInput(json: string): Record<string, unknown> {
  if (!json.trim()) return {}
  try {
    const parsed: unknown = JSON.parse(json)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return { [PARSE_ERROR_KEY]: true }
  }
}

function describeCall(name: string, input: Record<string, unknown>): string {
  const target = typeof input.path === 'string' ? input.path : typeof input.query === 'string' ? input.query : typeof input.command === 'string' ? input.command : ''
  const label = name.replace(/_/g, ' ')
  return target ? `${label}: ${truncate(String(target), 80)}` : label
}

/**
 * Redact secret-shaped substrings BEFORE truncating: a subagent's tool output
 * can surface a real secret from a .env or env var, and that text flows into
 * the summary the parent model reads. This is the last defense-in-depth choke
 * point for every subagent tool result.
 */
function compact(text: string): string {
  text = redactSecretsInText(text)
  const MAX = 4000
  return text && text.length > MAX ? `${text.slice(0, MAX)}\n… [truncated]` : text
}

function isTransient(text: string): boolean {
  return /timed out|timeout| ECONN|ETIMEDOUT|network|socket hang up|429|rate.?limit|temporarily/i.test(text || '')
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

/** Bound a counter Map by evicting oldest entries (insertion order) past `max`. */
function pruneCounterMap<V>(map: Map<string, V>, max: number): void {
  if (map.size <= max) return
  let excess = map.size - max
  for (const key of map.keys()) {
    if (excess-- <= 0) break
    map.delete(key)
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
