import type { ToolResult, IOrchestrationService } from '../../../contracts'
import type { Tool } from '../../types'

/**
 * `run_swarm` — the Code/Assistant workspace agent's gateway to the multi-agent
 * Swarm orchestrator. The parent agent stays in control: it decides WHEN a job
 * is big enough to delegate (a whole-codebase audit / upgrade / cross-cutting
 * fix), calls this tool, and gets a single compiled report back to act on. The
 * swarm handles the wave pipeline internally (bootstrap → mapping → analysis →
 * fixing → verifying → report), spawning + managing its own subagents, file
 * locks, contracts and commits — all streamed live to the Swarm view.
 *
 * It's `longRunning` (waves take minutes) and cancellation flows from the
 * parent task's abort signal straight into the run.
 */
export function createOrchestrationTools(orchestration: IOrchestrationService): Tool[] {
  const runSwarm: Tool = {
    name: 'run_swarm',
    description:
      'Delegate a LARGE, cross-cutting codebase job to the multi-agent Swarm orchestrator on the currently open ' +
      'project. Use this for whole-repo work that spans many files/modules — e.g. "audit the codebase for security ' +
      'issues", "upgrade a framework and fix every deprecation", "map the architecture and flag high-complexity ' +
      'modules". The swarm scans the repo, partitions it into slices with a dependency graph, then runs analysis ' +
      '(and optionally fixes + verification) in parallel waves of isolated subagents, and returns a consolidated ' +
      'report. Do NOT use it for a small, single-file, or purely local change — just do that yourself. ' +
      'Modes: set `fix:true` to let subagents EDIT code (scheduled contract-first under file locks, then verified ' +
      'with the project test/build command), and `commit:true` to commit each fix atomically. Read-only by default.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    // Read-only by default, so the static answer is false.
    destructive: false,
    /**
     * ...but `fix` lets subagents EDIT the codebase under file locks and `commit`
     * makes each fix a git commit. Declaring a blanket `destructive: false` meant
     * that under the `confirm-destructive` policy the owner was never asked
     * before a swarm rewrote and committed across the whole repo — the single
     * highest-blast-radius tool in the catalog ran unprompted, while a one-line
     * `write_file` prompted. Marking it destructive unconditionally would instead
     * prompt for harmless read-only audits, so the honest answer is per-input.
     */
    destructiveFor: (input) => input.fix === true || input.commit === true,
    approvalReason: (input) =>
      input.commit === true
        ? 'runs a multi-agent swarm that will EDIT files across the whole project and COMMIT each change to git'
        : input.fix === true
          ? 'runs a multi-agent swarm that will EDIT files across the whole project'
          : undefined,
    // Waves run for minutes — exempt from the 30s tool cap. Abort still
    // propagates through the parent task's signal.
    longRunning: true,
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'The concrete objective for the whole codebase, e.g. "find and fix unsafe input handling".'
        },
        deep: {
          type: 'boolean',
          description: 'Run LLM mapping + analysis waves via isolated subagents (slower, richer). Default false = fast deterministic scan only.'
        },
        fix: {
          type: 'boolean',
          description: 'Also run the fixing + verifying waves — subagents EDIT code under file locks, then run tests. Implies deep.'
        },
        commit: {
          type: 'boolean',
          description: 'Commit each fix atomically with the finding id (git only). Implies fix.'
        }
      },
      required: ['goal']
    },
    async run(input, signal): Promise<ToolResult> {
      const goal = typeof input.goal === 'string' ? input.goal.trim() : ''
      if (!goal) return { text: 'Provide a `goal` describing what the swarm should do across the codebase.', isError: true }
      const opts = {
        deep: input.deep === true,
        fix: input.fix === true,
        commit: input.commit === true
      }
      // Thread the parent task id so the swarm's subagent waves count against
      // the SAME per-task spawn budget as the parent's other subagents —
      // otherwise repeated run_swarm calls each get a fresh budget (fan-out).
      const parentTaskId = typeof input.__taskId === 'string' ? input.__taskId : undefined
      try {
        const summary = await orchestration.orchestrate(goal, opts, signal, parentTaskId)
        return { text: summary }
      } catch (err) {
        return { text: `Swarm failed: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }
    }
  }

  return [runSwarm]
}
