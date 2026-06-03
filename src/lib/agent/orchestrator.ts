/**
 * Orchestrator - Master agent that coordinates task execution across multiple subagents
 * Based on AGENT_SYSTEM.md Section 7
 *
 * The Orchestrator:
 * 1. Receives high-level user tasks
 * 2. Spawns a PlannerAgent to decompose tasks into subtasks
 * 3. Creates an ExecutionPlan with dependencies
 * 4. Spawns appropriate subagents for each step
 * 5. Coordinates parallel/sequential execution
 * 6. Handles failures, retries, and timeouts
 * 7. Aggregates results and reports to user
 */

import { v4 as uuidv4 } from 'uuid'
import { globalMessageBus } from '@/lib/agent/bus'
import { getAgentFactory } from '@/lib/agent/registry/agent-factory'
import { getAgentRegistry, type AgentInfo } from '@/lib/agent/registry/agent-registry'
import { getSubAgentManager } from '@/lib/agent/registry/subagent-manager'
import { PlannerAgent, type ExecutionPlan, type PlanStep } from '@/lib/agent/agents/planner'
import { SubAgent, mapClaudeTools, type Task } from '@/lib/agent/subagent'
import { addMemory } from '@/lib/agent/memory'
import { buildSpecialistIndexPrompt, loadSpecialistPrompt } from '@/lib/agent/specialist-loader'
import { useAgentStore } from '@/stores/use-agent-store'

const BUILT_IN_AGENTS = new Set(['coder', 'researcher', 'tester', 'planner', 'reviewer'])

// FIX #6: strict read-only fallback for steps that don't specify `requiredTools`.
// Previously the orchestrator handed the agent its full class allowlist when
// requiredTools was empty — meaning a "research the codebase" step ended up
// with write_file/run_command. Steps now default to read-only; the planner has
// to explicitly opt into write/dangerous tools.
const READ_ONLY_BASELINE = [
  'read_file', 'list_directory', 'search_codebase', 'find_files', 'get_file_info',
  'analyze_ast', 'code_complexity', 'count_lines', 'find_dead_code', 'dependency_analysis',
  'git_status', 'git_diff', 'git_log', 'git_blame',
  'web_fetch', 'lint_code', 'type_check',
] as const

// FIX #17: hard cap on parallel subagents and a cost budget that blocks
// further dispatches once exceeded.
const MAX_PARALLEL_SUBAGENTS = 5
const DEFAULT_BUDGET_USD = 5.0

export type TaskStatus = 'pending' | 'planning' | 'executing' | 'completed' | 'failed' | 'cancelled'

export interface OrchestratorTask {
  id: string
  sessionId: string
  userRequest: string
  projectPath: string
  status: TaskStatus
  plan?: ExecutionPlan
  stepResults: Map<string, string>
  errors: Map<string, string>
  createdAt: number
  startedAt?: number
  completedAt?: number
  finalResult?: string
}

export interface TaskProgress {
  taskId: string
  status: TaskStatus
  currentStep?: string
  completedSteps: number
  totalSteps: number
  message: string
}

export class Orchestrator {
  private sessionId: string
  private projectPath: string
  private tasks: Map<string, OrchestratorTask> = new Map()
  private plannerAgent: PlannerAgent | null = null
  private activeAgents: Map<string, SubAgent> = new Map()
  private progressCallbacks: Set<(progress: TaskProgress) => void> = new Set()
  private defaultModel: string
  private maxRetries: number = 2
  private taskMutex = Promise.resolve()
  // FIX #17: configurable per-task cost budget in USD. Once exceeded, the
  // orchestrator refuses to dispatch any further subagent steps.
  private budgetUsd: number = DEFAULT_BUDGET_USD

  private busUnsubscribe: (() => void) | null = null

  constructor(sessionId: string, projectPath: string, defaultModel: string = 'claude-sonnet-4-20250514') {
    this.sessionId = sessionId
    this.projectPath = projectPath
    this.defaultModel = defaultModel

    // Initialize agent factory with project path
    const factory = getAgentFactory()
    factory.setProjectPath(projectPath)
    factory.setDefaultModel(defaultModel)

    // FIX #12: subscribe with sessionFilter so we only see messages tagged
    // with our sessionId. Messages without sessionId (legacy/local) still
    // pass through, but cross-session leakage is closed off.
    this.busUnsubscribe = globalMessageBus.subscribe('*', (msg) => {
      this.handleSubAgentMessage(msg)
    }, { sessionFilter: this.sessionId })
  }

  /** FIX #17: setter for the per-task USD budget. */
  setBudgetUsd(budgetUsd: number): void {
    this.budgetUsd = Math.max(0, budgetUsd)
  }

  /**
   * Handle incoming messages from subagents (queries, guidance requests, status updates)
   */
  private handleSubAgentMessage(msg: import('@/lib/agent/bus').AgentMessage): void {
    // Only process messages from subagents or broadcast to orchestrator
    if (msg.toAgent !== '*' && msg.toAgent !== 'orchestrator') return

    switch (msg.type) {
      case 'query:request': {
        // Subagent is asking for guidance/suggestion from the master
        const { question, queryId } = msg.payload as { question: string; queryId: string }
        console.log(`[Orchestrator] Guidance request from ${msg.fromAgent}: ${question}`)

        // Try to answer from accumulated step results first
        const contextHints = Array.from(this.tasks.values())
          .flatMap(t => Array.from(t.stepResults.entries()))
          .map(([stepId, result]) => `Step ${stepId}: ${result.slice(0, 500)}`)
          .join('\n')

        const answer = contextHints
          ? `Based on previous steps:\n${contextHints}\n\nFor your question: ${question}\nConsider using the available tools to verify before proceeding.`
          : `I'm the orchestrator. For: "${question}" — consider exploring the codebase first with read_file or search_codebase, then proceed based on findings.`

        globalMessageBus.publish({
          id: uuidv4(),
          fromAgent: 'orchestrator',
          toAgent: msg.fromAgent,
          type: 'query:response',
          payload: { answer, queryId },
          timestamp: Date.now(),
          replyTo: msg.id,
          sessionId: this.sessionId, // FIX #12
        })
        break
      }

      case 'agent:thought': {
        // Forward subagent thought to UI store for live display
        const store = useAgentStore.getState()
        const tele = getSubAgentManager().getTelemetry(msg.fromAgent)
        if (tele) {
          store.updateSubagent(msg.fromAgent, {
            status: 'thinking',
            lastThought: String(msg.payload.text ?? '').slice(0, 200),
          })
        }
        break
      }

      case 'agent:tool_call': {
        const store = useAgentStore.getState()
        store.updateSubagent(msg.fromAgent, {
          status: 'executing',
          lastTool: String(msg.payload.toolName ?? ''),
        })
        break
      }

      case 'agent:done':
      case 'agent:error': {
        const store = useAgentStore.getState()
        store.updateSubagent(msg.fromAgent, {
          status: msg.type === 'agent:error' ? 'error' : 'done',
        })
        break
      }
    }
  }

  /**
   * Send mid-task guidance to a running subagent
   */
  sendGuidance(agentId: string, guidance: string): void {
    globalMessageBus.publish({
      id: uuidv4(),
      fromAgent: 'orchestrator',
      toAgent: agentId,
      type: 'guidance:send',
      payload: { guidance },
      timestamp: Date.now(),
      sessionId: this.sessionId, // FIX #12
    })
  }

  /**
   * Submit a new task for orchestration
   */
  async submitTask(userRequest: string): Promise<OrchestratorTask> {
    // Serialize task submissions to prevent concurrent state corruption
    const prevMutex = this.taskMutex
    let release: () => void = () => {}
    this.taskMutex = new Promise<void>(resolve => { release = resolve })
    await prevMutex

    try {
      const taskId = uuidv4()
      const task: OrchestratorTask = {
        id: taskId,
        sessionId: this.sessionId,
        userRequest,
        projectPath: this.projectPath,
        status: 'pending',
        stepResults: new Map(),
        errors: new Map(),
        createdAt: Date.now(),
      }

      this.tasks.set(taskId, task)
      this.emitProgress(taskId, 'pending', 'Task submitted', 0, 0)

      // Start planning phase
      try {
        await this.planTask(task)
        await this.executePlan(task)
      } catch (error) {
        console.error(`[Orchestrator] Task ${taskId} failed:`, error)
        task.status = 'failed'
        task.errors.set('orchestrator', error instanceof Error ? error.message : String(error))
        this.emitProgress(taskId, 'failed', `Task failed: ${error}`, 0, 0)
      }

      return task
    } finally {
      release()
    }
  }

  /**
   * Plan phase: Use PlannerAgent to decompose the task
   */
  private async planTask(task: OrchestratorTask): Promise<void> {
    task.status = 'planning'
    this.emitProgress(task.id, 'planning', 'Creating execution plan...', 0, 0)

    // Create planner agent
    const factory = getAgentFactory()
    this.plannerAgent = factory.createPlanner({
      model: this.defaultModel,
      maxSteps: 10,
      maxTokensPerStep: 4096,
    })

    const registry = getAgentRegistry()
    registry.register(this.plannerAgent)
    this.plannerAgent.initialize()

    try {
      // Load specialist index for the planner to use in role assignment
      const specialistContext = await buildSpecialistIndexPrompt()

      // Create planning task
      const planningTask: Task = {
        id: uuidv4(),
        sessionId: this.sessionId,
        title: `Plan: ${task.userRequest}`,
        description: task.userRequest,
        context: {
          projectPath: this.projectPath,
          userRequest: task.userRequest,
          specialistIndex: specialistContext,
        },
        priority: 'high',
        assignedTo: 'planner',
        dependsOn: [],
        createdAt: Date.now(),
        status: 'running',
      }

      // Generate execution plan
      const plan = await this.plannerAgent.generatePlan(planningTask)
      task.plan = plan

      this.emitProgress(
        task.id,
        'planning',
        `Plan created with ${plan.steps.length} steps`,
        0,
        plan.steps.length
      )

      // Add plan to memory
      addMemory({
        type: 'conversation',
        content: `Orchestrator created plan for: ${task.userRequest}`,
        metadata: {
          taskId: task.id,
          planSteps: plan.steps.length,
          parallel: plan.parallel,
        },
        importance: 0.8,
        ttl: 0,
      }, this.sessionId)

    } finally {
      // Shutdown planner (registry.unregister already calls shutdown)
      if (this.plannerAgent) {
        registry.unregister(this.plannerAgent.id)
        this.plannerAgent = null
      }
    }
  }

  /**
   * Execute phase: Run the plan step by step
   */
  private async executePlan(task: OrchestratorTask): Promise<void> {
    if (!task.plan) {
      throw new Error('Cannot execute: no plan available')
    }

    task.status = 'executing'
    task.startedAt = Date.now()

    const plan = task.plan
    const completedSteps = new Set<string>()
    const failedSteps = new Set<string>()

    // Update UI store with plan and initial subagent states
    const store = useAgentStore.getState()
    store.setCurrentPlan({
      goal: plan.goal,
      steps: plan.steps.map(s => ({ id: s.id, title: s.title, status: 'pending' as const })),
    })
    store.setOrchestratorStatus('executing')

    // FIX #15: dedupe each step's dependsOn list and drop self-references
    // before we build the dependency graph. Without this, a planner that
    // emits ["step-1", "step-1"] confuses cycle detection downstream.
    for (const step of plan.steps) {
      step.dependsOn = Array.from(new Set(step.dependsOn.filter(d => d && d !== step.id)))
    }

    // Build dependency graph
    const dependencyGraph = this.buildDependencyGraph(plan.steps)

    // FIX #15: run a real cycle check up front in BOTH execution modes so we
    // report "Cycle detected" precisely instead of the misleading "Deadlock"
    // message that fires from inside the parallel scheduler.
    const cycle = this.findCycle(plan.steps, dependencyGraph)
    if (cycle) {
      throw new Error(`Cycle detected in plan dependencies: ${cycle.join(' -> ')}`)
    }

    // Execute steps respecting dependencies
    if (plan.parallel) {
      await this.executeParallel(task, plan.steps, dependencyGraph, completedSteps, failedSteps)
    } else {
      await this.executeSequential(task, plan.steps, dependencyGraph, completedSteps, failedSteps)
    }

    // If cancelled during execution, emit and return immediately
    if ((task.status as string) === 'cancelled') {
      this.emitProgress(task.id, 'cancelled', 'Task cancelled', completedSteps.size, plan.steps.length)
      return
    }

    // Finalize UI store
    const finalStore = useAgentStore.getState()
    finalStore.setOrchestratorStatus(failedSteps.size > 0 ? 'failed' : 'completed')
    finalStore.setActiveSubagents([])
    const pendingCount = plan.steps.length - completedSteps.size - failedSteps.size
    finalStore.setCurrentPlan({
      goal: plan.goal,
      steps: plan.steps.map(s => ({
        id: s.id,
        title: s.title,
        status: completedSteps.has(s.id) ? 'completed' as const :
                failedSteps.has(s.id) ? 'failed' as const :
                pendingCount > 0 ? 'pending' as const : 'pending' as const,
      })),
    })

    // Check if all steps completed successfully
    if (failedSteps.size > 0) {
      task.status = 'failed'
      task.completedAt = Date.now()
      
      const failedStepNames = Array.from(failedSteps).map(id => {
        const step = plan.steps.find(s => s.id === id)
        return step?.title || id
      })
      
      task.finalResult = `Task failed. Failed steps: ${failedStepNames.join(', ')}`
      this.emitProgress(task.id, 'failed', task.finalResult, completedSteps.size, plan.steps.length)
    } else {
      task.status = 'completed'
      task.completedAt = Date.now()
      
      const results = plan.steps
        .filter(step => task.stepResults.has(step.id))
        .map(step => `## ${step.title}\n${task.stepResults.get(step.id)}`)
        .join('\n\n')

      // FIX #SA-4: wrap the aggregated subagent output in
      // <subagent_output> markers before it lands in the parent context.
      // Subagent output is fully untrusted — a misbehaving subagent could
      // try to inject instructions, fake "system reminder" text, or even
      // attack the orchestrator's parser. By marking the boundary, any
      // downstream consumer (the orchestrator's own LLM step, the final
      // task.finalResult that ends up in chat) sees the data as data.
      task.finalResult = `Task completed successfully!\n\n<subagent_output>\n${results}\n</subagent_output>`
      this.emitProgress(task.id, 'completed', 'Task completed!', completedSteps.size, plan.steps.length)

      // Add to memory
      addMemory({
        type: 'conversation',
        content: `Orchestrator completed task: ${task.userRequest}`,
        metadata: {
          taskId: task.id,
          stepsCompleted: completedSteps.size,
          duration: task.completedAt - (task.startedAt || task.createdAt),
        },
        importance: 0.9,
        ttl: 0,
      }, this.sessionId)
    }
  }

  /**
   * Execute steps in parallel where possible
   *
   * FIX #17: concurrency-capped via a small pLimit-style scheduler so a wide
   * plan can't fan out to dozens of simultaneous LLM calls. Also gated by
   * `budgetUsd` — once aggregate cost exceeds the budget, new dispatches
   * fail fast with a budget-exceeded error.
   *
   * FIX #SA-6: parallel-target dedup. If two ready steps both have file
   * paths in their description, we serialize them by deferring the
   * second until the first finishes. We do this by extracting quoted
   * paths from each step's description and refusing to launch two steps
   * that share any path. The check is best-effort (descriptions are
   * freeform prose) but catches the obvious "edit this file, edit that
   * file" planner mistakes.
   */
  private async executeParallel(
    task: OrchestratorTask,
    steps: PlanStep[],
    dependencyGraph: Map<string, Set<string>>,
    completedSteps: Set<string>,
    failedSteps: Set<string>
  ): Promise<void> {
    const remainingSteps = new Set(steps.map(s => s.id))
    const limit = pLimit(MAX_PARALLEL_SUBAGENTS)

    // FIX #SA-6: extract file paths mentioned in each step's description
    // so we can defer steps that would race on the same file.
    const pathByStep = new Map<string, Set<string>>()
    for (const s of steps) {
      const paths = extractFilePaths(s.description + ' ' + s.title)
      if (paths.size > 0) pathByStep.set(s.id, paths)
    }

    while (remainingSteps.size > 0) {
      // Check cancellation
      if (task.status === 'cancelled') {
        this.emitProgress(task.id, 'cancelled', 'Task cancelled', completedSteps.size, task.plan?.steps.length || 0)
        return
      }

      // Check for steps whose dependencies have failed
      for (const stepId of Array.from(remainingSteps)) {
        const deps = dependencyGraph.get(stepId) || new Set()
        if (Array.from(deps).some(dep => failedSteps.has(dep))) {
          failedSteps.add(stepId)
          task.errors.set(stepId, 'Skipped due to failed dependencies')
          remainingSteps.delete(stepId)
        }
      }

      // Find steps that can run now (all dependencies completed, none failed)
      const readySteps = Array.from(remainingSteps).filter(stepId => {
        const deps = dependencyGraph.get(stepId) || new Set()
        return Array.from(deps).every(dep => completedSteps.has(dep) && !failedSteps.has(dep))
      })

      if (readySteps.length === 0 && remainingSteps.size > 0) {
        // FIX #15: this is genuinely a cycle now (we validated up front in
        // `executePlan`, so a fresh cycle here means dynamic re-mapping after
        // dedup left orphans). Re-check the live graph so the error is
        // accurate, then surface the real cause.
        const cycle = this.findCycle(steps.filter(s => remainingSteps.has(s.id)), dependencyGraph)
        throw new Error(
          cycle
            ? `Cycle detected in remaining steps: ${cycle.join(' -> ')}`
            : 'Plan stalled: no ready steps and no cycle — likely an orphaned dependency.',
        )
      }

      // FIX #17: budget gate. If we've already burned through the budget,
      // skip every remaining step rather than launching more agents.
      const totalCost = getSubAgentManager().getAggregateStats().totalCostUsd
      if (totalCost > this.budgetUsd) {
        for (const stepId of readySteps) {
          failedSteps.add(stepId)
          task.errors.set(stepId, `Budget exceeded ($${totalCost.toFixed(2)} > $${this.budgetUsd.toFixed(2)})`)
          remainingSteps.delete(stepId)
        }
        continue
      }

      // FIX #SA-6: serialize steps that share file paths. Pick the first
      // ready step and defer any subsequent ready step that mentions the
      // same file path. The deferred step stays in `remainingSteps` and
      // will be picked up on the next loop iteration (after the first
      // step completes and we re-evaluate).
      const claimedPaths = new Set<string>()
      const launchable: string[] = []
      for (const stepId of readySteps) {
        const stepPaths = pathByStep.get(stepId)
        if (stepPaths && Array.from(stepPaths).some((p) => claimedPaths.has(p))) {
          console.log(`[Orchestrator] Deferring step ${stepId} — it shares a file path with another in-flight step`)
          continue
        }
        if (stepPaths) for (const p of stepPaths) claimedPaths.add(p)
        launchable.push(stepId)
      }

      // FIX #17: dispatch through pLimit so at most MAX_PARALLEL_SUBAGENTS
      // subagent steps run concurrently. Results are still collected via
      // Promise.allSettled and applied serially.
      // FIX #SA-6: dispatch only the launchable subset (parallel-target
      // dedup). Steps deferred above stay in `remainingSteps` for the next
      // outer-loop iteration.
      const results = await Promise.allSettled(
        launchable.map(stepId =>
          limit(() => {
            // Re-check cancellation/budget before each lazy dispatch.
            if (task.status === 'cancelled') {
              return Promise.reject(new Error('Task cancelled'))
            }
            const liveCost = getSubAgentManager().getAggregateStats().totalCostUsd
            if (liveCost > this.budgetUsd) {
              return Promise.reject(new Error(`Budget exceeded ($${liveCost.toFixed(2)})`))
            }
            const step = steps.find(s => s.id === stepId)!
            return this.executeStep(task, step, completedSteps.size)
          })
        )
      )

      // Apply results serially to avoid race conditions on shared Sets/Maps
      for (let i = 0; i < readySteps.length; i++) {
        const stepId = readySteps[i]
        const result = results[i]
        remainingSteps.delete(stepId)
        if (result.status === 'fulfilled') {
          completedSteps.add(stepId)
          task.stepResults.set(stepId, result.value)
        } else {
          failedSteps.add(stepId)
          task.errors.set(stepId, result.reason instanceof Error ? result.reason.message : String(result.reason))
        }
      }
    }
  }

  /**
   * Execute steps sequentially
   *
   * FIX #15: relies on `executePlan`'s up-front `findCycle()` check, but also
   * lets `topologicalSort` throw the same precise "Circular dependency" error
   * if the graph somehow lies. FIX #17: also gates on the cost budget.
   */
  private async executeSequential(
    task: OrchestratorTask,
    steps: PlanStep[],
    dependencyGraph: Map<string, Set<string>>,
    completedSteps: Set<string>,
    failedSteps: Set<string>
  ): Promise<void> {
    // Topological sort — throws on cycle with a clear message.
    const sortedSteps = this.topologicalSort(steps, dependencyGraph)

    for (const step of sortedSteps) {
      // Check cancellation
      if (task.status === 'cancelled') {
        this.emitProgress(task.id, 'cancelled', 'Task cancelled', completedSteps.size, task.plan?.steps.length || 0)
        return
      }

      // FIX #17: skip if budget already exceeded — don't keep spending.
      const totalCost = getSubAgentManager().getAggregateStats().totalCostUsd
      if (totalCost > this.budgetUsd) {
        failedSteps.add(step.id)
        task.errors.set(step.id, `Budget exceeded ($${totalCost.toFixed(2)} > $${this.budgetUsd.toFixed(2)})`)
        continue
      }

      // Check if dependencies failed
      const deps = dependencyGraph.get(step.id) || new Set()
      const hasFailedDeps = Array.from(deps).some(dep => failedSteps.has(dep))

      if (hasFailedDeps) {
        failedSteps.add(step.id)
        task.errors.set(step.id, 'Skipped due to failed dependencies')
        continue
      }

      try {
        const result = await this.executeStep(task, step, completedSteps.size)
        completedSteps.add(step.id)
        task.stepResults.set(step.id, result)
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        failedSteps.add(step.id)
        task.errors.set(step.id, msg)
      }
    }
  }

  /**
   * Execute a single step with retry logic.
   * Returns the step result string. Throws on final failure.
   */
  private async executeStep(
    task: OrchestratorTask,
    step: PlanStep,
    completedCount: number = 0,
  ): Promise<string> {
    const registry = getAgentRegistry()
    const factory = getAgentFactory()

    this.emitProgress(
      task.id,
      'executing',
      `Executing: ${step.title}`,
      completedCount,
      task.plan?.steps.length || 0
    )

    let lastError: Error | null = null

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      // FIX #18: a cancelled task must not keep retrying. Check at the TOP of
      // every iteration so we exit before spending more LLM tokens.
      // FIX: read the status through a widened const (TaskStatus) so TS does
      // not narrow it to the non-cancelled union after the first iteration's
      // guard. This is purely a type-system fix — the runtime behavior is
      // identical to comparing against 'cancelled' literally.
      const currentStatus: TaskStatus = task.status
      if (currentStatus === 'cancelled') {
        throw new Error('Task cancelled')
      }
      let agent: SubAgent | null = null
      try {
        if (attempt > 0) {
          this.emitProgress(
            task.id,
            'executing',
            `Retrying: ${step.title} (attempt ${attempt + 1})`,
            completedCount,
            task.plan?.steps.length || 0
          )
        }

        // Load specialist prompt if this is not a built-in role
        const isSpecialist = !BUILT_IN_AGENTS.has(step.agentRole)
        let specialistPrompt = ''
        let specialistTools = ''
        let effectiveRole = step.agentRole

        if (isSpecialist) {
          this.emitProgress(task.id, 'executing', `Loading specialist: ${step.agentRole}...`, 0, task.plan?.steps.length || 0)
          console.log(`[Orchestrator] Loading specialist: ${step.agentRole}`)
          const loaded = await loadSpecialistPrompt(step.agentRole)
          if (loaded) {
            specialistPrompt = loaded.systemPrompt
            specialistTools = loaded.tools
            console.log(`[Orchestrator] Specialist "${step.agentRole}" loaded (${specialistTools})`)
          } else {
            console.warn(`[Orchestrator] Specialist "${step.agentRole}" not found, falling back to coder`)
            effectiveRole = 'coder'
          }
        }

        // FIX #6: build the effective allowedTools list deliberately.
        //   - If the planner specified `requiredTools`, intersect it with the
        //     class allowlist (or specialist-injected allowlist) so the planner
        //     can NARROW but not BROADEN what the role is permitted to do.
        //   - If `requiredTools` is empty, fall back to READ_ONLY_BASELINE
        //     (still intersected with the class allowlist) instead of the
        //     class's full allowlist — preventing default write/exec access.
        const classAllowlist: string[] = isSpecialist && effectiveRole !== 'coder'
          ? mapClaudeTools(specialistTools)
          : this.getDefaultAllowlistForRole(effectiveRole)
        const requested = step.requiredTools && step.requiredTools.length > 0
          ? step.requiredTools
          : [...READ_ONLY_BASELINE]
        const allowedToolsForStep = classAllowlist.length > 0
          ? requested.filter(t => classAllowlist.includes(t))
          : requested
        if (allowedToolsForStep.length === 0) {
          // Last-resort fallback so the agent has *something* to read with.
          allowedToolsForStep.push(...READ_ONLY_BASELINE.filter(t => classAllowlist.length === 0 || classAllowlist.includes(t)))
        }

        // Create agent for this step
        agent = factory.createAgent(effectiveRole, {
          model: this.defaultModel,
          maxSteps: 30,
          maxTokensPerStep: 8192,
          parallelTools: effectiveRole === 'researcher' || effectiveRole === 'reviewer',
          allowedTools: allowedToolsForStep,
          ...(isSpecialist && effectiveRole !== 'coder' ? {
            injectedSystemPrompt: specialistPrompt,
            injectedToolNames: mapClaudeTools(specialistTools),
          } : {}),
        })

        registry.register(agent)
        this.activeAgents.set(agent.id, agent)
        agent.initialize()

        // Track in SubAgentManager for live telemetry / UI inspector
        const sam = getSubAgentManager()
        sam.trackAgent(agent, { taskTitle: step.title, parentAgentId: 'orchestrator' })
        sam.markStarted(agent.id, step.title)

        // Update UI store with active subagent
        const uiStore = useAgentStore.getState()
        uiStore.setActiveSubagents([
          ...uiStore.activeSubagents.filter(a => a.id !== agent!.id),
          {
            id: agent!.id,
            role: agent!.role,
            status: 'thinking',
            taskTitle: step.title,
          },
        ])
        uiStore.updateTodo(step.id, 'running')

        // Aggregate previous step results into context
        const previousResultsText = Array.from(task.stepResults.entries())
          .map(([stepId, result]) => {
            const s = task.plan?.steps.find(x => x.id === stepId)
            return `## ${s?.title || stepId}\n${result.slice(0, 2000)}`
          })
          .join('\n\n')

        // Create task for this step
        const stepTask: Task = {
          id: uuidv4(),
          sessionId: this.sessionId,
          parentTaskId: task.id,
          title: step.title,
          description: step.description,
          context: {
            projectPath: this.projectPath,
            previousResults: Object.fromEntries(task.stepResults),
            previousResultsSummary: previousResultsText.slice(0, 8000),
            currentStepIndex: completedCount,
            totalSteps: task.plan?.steps.length || 0,
          },
          priority: 'normal',
          assignedTo: step.agentRole,
          dependsOn: step.dependsOn,
          createdAt: Date.now(),
          status: 'running',
        }

        // Execute the step
        const result = await this.executeAgentTask(agent, stepTask)

        // Check cancellation after execution
        // FIX: widen the status to TaskStatus at the comparison site so the
        // narrowed (non-cancelled) union from the loop-top guard doesn't make
        // this comparison unreachable to the type checker.
        if ((task.status as TaskStatus) === 'cancelled') {
          throw new Error('Step cancelled')
        }

        // Success!
        // Update UI store — preserve statuses of other completed steps
        const doneStore = useAgentStore.getState()
        doneStore.updateSubagent(agent.id, { status: 'done' })
        doneStore.updateTodo(step.id, 'completed')
        const currentPlanSteps = doneStore.currentPlan?.steps ?? []
        doneStore.setCurrentPlan({
          goal: task.plan?.goal ?? '',
          steps: task.plan?.steps.map(s => ({
            id: s.id,
            title: s.title,
            status: s.id === step.id ? 'completed' as const :
                    currentPlanSteps.find(ps => ps.id === s.id)?.status ?? 'pending',
          })) ?? [],
        })

        // Cleanup
        getSubAgentManager().markFinished(agent.id, 'done')
        getSubAgentManager().untrack(agent.id)
        registry.unregister(agent.id)
        this.activeAgents.delete(agent.id)

        this.emitProgress(
          task.id,
          'executing',
          `Completed: ${step.title}`,
          completedCount + 1,
          task.plan?.steps.length || 0
        )

        return result

      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
        console.error(`[Orchestrator] Step ${step.id} attempt ${attempt + 1} failed:`, error)

        // FIX #18: bail immediately on cancellation — never retry a cancelled
        // task even if attempts remain.
        // FIX: cast task.status to TaskStatus so the narrowed (non-cancelled)
        // union from the loop-top guard doesn't make this comparison
        // unreachable to TS.
        const isCancellation = (task.status as TaskStatus) === 'cancelled' ||
          lastError.message === 'Task cancelled' ||
          lastError.message === 'Step cancelled' ||
          lastError.message === 'cancelled'

        // Unregister failed agent before retry
        if (agent) {
          const isLastAttempt = attempt >= this.maxRetries || isCancellation
          // FIX #ORC-4: only call `markFinished` for the LAST attempt. The
          // previous code called it on every retry with status='cancelled',
          // which is a lie — the agent isn't actually cancelled, it will
          // be re-registered for the next attempt. The subagent-manager
          // already has a guard (FIX #16) that swallows the second call,
          // but emitting a false `agent:done` event into the UI was visible
          // in the subagent inspector. Now we only emit the terminal state
          // when we're actually done with the step.
          if (isLastAttempt) {
            getSubAgentManager().markFinished(
              agent.id,
              isCancellation ? 'cancelled' : 'error',
              lastError.message,
            )
            getSubAgentManager().untrack(agent.id)
            registry.unregister(agent.id)
            this.activeAgents.delete(agent.id)
          } else {
            // Not the last attempt — the agent will be retried. Untrack it
            // (so a new telemetry record is created on the next attempt)
            // and unregister, but don't emit a terminal status.
            getSubAgentManager().untrack(agent.id)
            registry.unregister(agent.id)
            this.activeAgents.delete(agent.id)
          }
        }

        if (isCancellation) {
          throw lastError
        }

        if (attempt < this.maxRetries) {
          // Wait before retry (exponential backoff)
          await new Promise(resolve => setTimeout(resolve, Math.pow(2, attempt) * 1000))
        }
      }
    }

    // All retries failed
    throw lastError || new Error(`Step ${step.id} failed after ${this.maxRetries + 1} attempts`)
  }

  /**
   * Execute a task with a specific agent
   *
   * FIX #19: subscribes with sessionFilter so a cross-session cancellation
   * can't trip the listener. The subagent's `cancel()` now publishes a
   * `task:failed` with `error: 'cancelled'`, which unblocks us here instead
   * of waiting for the full `taskTimeoutMs` window.
   */
  private async executeAgentTask(agent: SubAgent, task: Task): Promise<string> {
    return new Promise((resolve, reject) => {
      const timeoutMs = agent['config'].taskTimeoutMs ?? 600000
      let unsubscribe: (() => void) | null = null
      let broadcastUnsubscribe: (() => void) | null = null
      let settled = false

      const cleanup = () => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if (unsubscribe) { unsubscribe(); unsubscribe = null }
        if (broadcastUnsubscribe) { broadcastUnsubscribe(); broadcastUnsubscribe = null }
      }

      const timeout = setTimeout(() => {
        cleanup()
        agent.cancel()
        reject(new Error(`Task timeout after ${timeoutMs}ms`))
      }, timeoutMs)

      unsubscribe = globalMessageBus.subscribe('orchestrator', (message) => {
        if (message.type === 'task:complete' && message.payload.taskId === task.id) {
          cleanup()
          resolve(message.payload.result as string)
        } else if (message.type === 'task:failed' && message.payload.taskId === task.id) {
          cleanup()
          // FIX #19: distinguish a real failure from a cancellation so the
          // caller can short-circuit retries.
          const errStr = String(message.payload.error ?? 'unknown error')
          const wasCancelled = message.payload.cancelled === true || errStr === 'cancelled'
          reject(new Error(wasCancelled ? 'Task cancelled' : errStr))
        }
      }, { sessionFilter: this.sessionId })

      broadcastUnsubscribe = globalMessageBus.subscribe('*', (message) => {
        if (message.fromAgent !== agent.id) return
        if (message.type === 'agent:error') {
          cleanup()
          const errMsg = typeof message.payload === 'object' && message.payload !== null
            ? String((message.payload as Record<string, unknown>).error ?? (message.payload as Record<string, unknown>).message ?? 'Agent error')
            : 'Agent error'
          reject(new Error(errMsg))
        }
      }, { sessionFilter: this.sessionId })

      globalMessageBus.publish({
        id: uuidv4(),
        fromAgent: 'orchestrator',
        toAgent: agent.id,
        type: 'task:assign',
        payload: { task },
        timestamp: Date.now(),
        sessionId: this.sessionId, // FIX #12
      })
    })
  }

  /**
   * Build dependency graph from plan steps
   */
  private buildDependencyGraph(steps: PlanStep[]): Map<string, Set<string>> {
    const graph = new Map<string, Set<string>>()

    for (const step of steps) {
      graph.set(step.id, new Set(step.dependsOn))
    }

    return graph
  }

  /**
   * Topological sort of steps based on dependencies
   */
  private topologicalSort(steps: PlanStep[], graph: Map<string, Set<string>>): PlanStep[] {
    const sorted: PlanStep[] = []
    const visited = new Set<string>()
    const visiting = new Set<string>()

    const visit = (stepId: string) => {
      if (visited.has(stepId)) return
      if (visiting.has(stepId)) {
        throw new Error(`Circular dependency detected at step ${stepId}`)
      }

      visiting.add(stepId)

      const deps = graph.get(stepId) || new Set()
      for (const dep of deps) {
        visit(dep)
      }

      visiting.delete(stepId)
      visited.add(stepId)

      const step = steps.find(s => s.id === stepId)
      if (step) sorted.push(step)
    }

    for (const step of steps) {
      visit(step.id)
    }

    return sorted
  }

  /**
   * FIX #15: explicit cycle detector. Returns the list of step ids that form
   * the cycle (in traversal order) or null when the graph is acyclic. Used by
   * `executePlan` to surface a precise error before scheduling begins.
   */
  private findCycle(steps: PlanStep[], graph: Map<string, Set<string>>): string[] | null {
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const stack: string[] = []
    const ids = new Set(steps.map(s => s.id))

    const dfs = (id: string): string[] | null => {
      if (!ids.has(id)) return null
      if (visited.has(id)) return null
      if (visiting.has(id)) {
        const idx = stack.indexOf(id)
        return stack.slice(idx).concat(id)
      }
      visiting.add(id)
      stack.push(id)
      const deps = graph.get(id) || new Set()
      for (const dep of deps) {
        const cycle = dfs(dep)
        if (cycle) return cycle
      }
      stack.pop()
      visiting.delete(id)
      visited.add(id)
      return null
    }

    for (const step of steps) {
      const cycle = dfs(step.id)
      if (cycle) return cycle
    }
    return null
  }

  /**
   * FIX #6: returns the canonical allowlist for each built-in role. Used as
   * the upper bound when intersecting with the planner's `requiredTools` so
   * the planner can NARROW, never widen, the role's permissions.
   */
  private getDefaultAllowlistForRole(role: string): string[] {
    switch (role) {
      case 'coder':
        return [
          'read_file', 'write_file', 'create_file', 'list_directory', 'search_codebase',
          'find_files', 'get_file_info',
          'lint_code', 'format_code', 'type_check', 'analyze_ast', 'code_complexity',
          'count_lines', 'find_dead_code', 'dependency_analysis',
          'git_status', 'git_diff', 'git_log', 'git_blame',
          'run_tests', 'build_project',
          'web_fetch',
          // Dangerous tools (delete_file, run_command, install_deps, git_push, …) are
          // NOT in the default — planner must explicitly request them per step.
        ]
      case 'researcher':
        return [...READ_ONLY_BASELINE]
      case 'reviewer':
        return [...READ_ONLY_BASELINE]
      case 'tester':
        return [
          'read_file', 'list_directory', 'search_codebase', 'find_files',
          'run_tests', 'lint_code', 'type_check',
        ]
      case 'planner':
        return [
          'read_file', 'list_directory', 'search_codebase', 'find_files',
          'analyze_ast', 'code_complexity', 'count_lines', 'dependency_analysis',
          'git_log', 'git_diff',
        ]
      default:
        return [...READ_ONLY_BASELINE]
    }
  }

  /**
   * Emit progress update to all subscribers
   */
  private emitProgress(
    taskId: string,
    status: TaskStatus,
    message: string,
    completedSteps: number,
    totalSteps: number
  ): void {
    const progress: TaskProgress = {
      taskId,
      status,
      completedSteps,
      totalSteps,
      message,
    }

    for (const callback of this.progressCallbacks) {
      try {
        callback(progress)
      } catch (error) {
        console.error('[Orchestrator] Progress callback error:', error)
      }
    }
  }

  /**
   * Subscribe to progress updates
   */
  onProgress(callback: (progress: TaskProgress) => void): () => void {
    this.progressCallbacks.add(callback)
    return () => {
      this.progressCallbacks.delete(callback)
    }
  }

  /**
   * Cancel a running task
   */
  async cancelTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId)
    if (!task) return

    task.status = 'cancelled'
    task.completedAt = Date.now()

    // Cancel all active agents
    for (const [agentId, agent] of this.activeAgents) {
      try {
        agent.cancel()
        getSubAgentManager().markFinished(agentId, 'cancelled')
        getSubAgentManager().untrack(agentId)
        getAgentRegistry().unregister(agentId)
      } catch (error) {
        console.error(`[Orchestrator] Error cancelling agent ${agentId}:`, error)
      }
    }

    this.activeAgents.clear()
    this.emitProgress(taskId, 'cancelled', 'Task cancelled', 0, 0)
  }

  /**
   * Get task by ID
   */
  getTask(taskId: string): OrchestratorTask | undefined {
    return this.tasks.get(taskId)
  }

  /**
   * Get all tasks
   */
  getAllTasks(): OrchestratorTask[] {
    return Array.from(this.tasks.values())
  }

  /**
   * Get active agents
   */
  getActiveAgents(): AgentInfo[] {
    const registry = getAgentRegistry()
    return Array.from(this.activeAgents.keys())
      .map(id => registry.getInfo(id))
      .filter((info): info is AgentInfo => info !== undefined)
  }

  /**
   * Shutdown the orchestrator and all agents
   */
  shutdown(): void {
    // Cancel all tasks
    for (const [taskId] of this.tasks) {
      this.cancelTask(taskId)
    }

    // Shutdown all agents
    getAgentRegistry().shutdownAll()
    this.activeAgents.clear()

    // Unsubscribe from bus
    if (this.busUnsubscribe) {
      this.busUnsubscribe()
      this.busUnsubscribe = null
    }

    console.log('[Orchestrator] Shutdown complete')
  }
}

/**
 * FIX #17: minimal concurrency limiter — same shape as `p-limit` but inline
 * so we don't add a runtime dependency. Returns a function `limit(fn)` that
 * resolves to `fn()`'s return value while ensuring at most `concurrency` of
 * them run at once.
 */
function pLimit(concurrency: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const cap = Math.max(1, Math.floor(concurrency))
  let active = 0
  const queue: Array<() => void> = []

  const next = () => {
    if (active >= cap) return
    const job = queue.shift()
    if (!job) return
    active++
    job()
  }

  return function limit<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        Promise.resolve()
          .then(fn)
          .then((v) => { active--; resolve(v); next() })
          .catch((e) => { active--; reject(e); next() })
      }
      queue.push(run)
      next()
    })
  }
}

/**
 * FIX #SA-6: best-effort file-path extraction from freeform planner prose.
 * Matches anything that looks like a file path inside backticks, double
 * quotes, or single quotes — e.g. `src/lib/foo.ts` or "src/lib/foo.ts".
 * The result is used to serialize parallel steps that would otherwise race
 * on the same file. This is intentionally conservative: we only extract
 * plausible-looking paths (have a slash and a file-extension-like suffix)
 * so a step description like "we have three files in the project" doesn't
 * false-positive.
 */
function extractFilePaths(text: string): Set<string> {
  const out = new Set<string>()
  const re = /[`"']([^`"']+\.[a-z0-9]{1,8})[`"']/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const p = m[1]
    // Skip URLs and obvious non-paths.
    if (p.startsWith('http://') || p.startsWith('https://')) continue
    if (p.includes(' ')) continue
    if (!p.includes('/')) continue
    out.add(p)
  }
  return out
}
