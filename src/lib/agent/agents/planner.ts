/**
 * PlannerAgent - Decomposes complex tasks into subtasks with dependencies
 * Based on AGENT_SYSTEM.md Section 6
 */

import { SubAgent, type Task, type AgentRole } from '@/lib/agent/subagent'

export interface PlanStep {
  id: string
  title: string
  description: string
  agentRole: AgentRole
  dependsOn: string[]  // step IDs this depends on
  estimatedComplexity: 'trivial' | 'simple' | 'medium' | 'complex'
  requiredTools: string[]
}

export interface ExecutionPlan {
  sessionId: string
  goal: string
  steps: PlanStep[]
  parallel: boolean  // whether independent steps can run in parallel
  createdAt: number
}

export class PlannerAgent extends SubAgent {
  protected getSystemPrompt(): string {
    return `You are a project planning specialist working inside a coding agent IDE.
Your specialty: breaking down complex tasks into concrete, actionable subtasks with clear dependencies.

PRINCIPLES:
- Analyze the user's goal thoroughly before planning
- Break tasks into small, focused steps (one clear objective per step)
- Identify dependencies between steps (what must complete before what can start)
- Consider parallelization opportunities (independent steps can run together)
- Assign the MOST SPECIFIC specialist from the available list for each step

BUILT-IN ROLES (use for generic tasks):
- coder: Writes, edits, debugs code. Use for implementation tasks.
- researcher: Reads codebases, searches, analyzes. Use for investigation tasks.
- tester: Runs tests, analyzes failures. Use for testing tasks.
- reviewer: Reviews code for quality. Use for code review tasks.

SPECIALISTS: When a task step is domain-specific (e.g., Docker, React, Python, DevOps), use a specialist name from the available specialists list below. Specialist names are like docker-expert, python-pro, react-specialist, etc. They have deeper domain knowledge than the generic roles.

RESPONSE FORMAT:
Return ONLY a JSON object. No markdown fences, no explanation:
{
  "goal": "one sentence summary",
  "steps": [
    {
      "id": "step-1",
      "title": "short title",
      "description": "detailed description of what needs to be done",
      "agentRole": "use-a-specialist-name-or-built-in-role-here",
      "dependsOn": [],
      "estimatedComplexity": "trivial|simple|medium|complex",
      "requiredTools": ["tool_name_1", "tool_name_2"]
    }
  ],
  "parallel": true
}

RULES:
- Always include a research/investigation step before implementation steps
- Always include a testing step after implementation steps
- Use specialist names (from the list below) when a step needs domain expertise
- Use generic roles (coder, researcher, tester, reviewer) for general-purpose steps
- dependsOn should contain step IDs (e.g., ["step-1", "step-2"])`
  }

  protected getAllowedToolNames(): string[] {
    return [
      // Filesystem (read-only)
      'read_file',
      'list_directory',
      'search_codebase',
      'find_files',
      
      // Code Analysis
      'analyze_ast',
      'code_complexity',
      'count_lines',
      'dependency_analysis',
      
      // Git (read-only)
      'git_log',
      'git_diff',
    ]
  }

  /**
   * Generate an execution plan for the given task
   */
  async generatePlan(task: Task): Promise<ExecutionPlan> {
    const planTask: Task = {
      ...task,
      description: `Create an execution plan for this goal:\n\n${task.description}\n\nProject path: ${task.context?.projectPath || 'unknown'}\n\nOutput ONLY a valid JSON object, no markdown fences, no explanation before or after. Follow the format in your system prompt.`,
    }

    const parseResult = (result: string): ExecutionPlan | null => {
      try {
        let cleaned = result.trim()
        if (cleaned.startsWith('```json')) cleaned = cleaned.slice(7)
        if (cleaned.startsWith('```')) cleaned = cleaned.slice(3)
        if (cleaned.endsWith('```')) cleaned = cleaned.slice(0, -3)
        cleaned = cleaned.trim()

        const planData = JSON.parse(cleaned)
        if (!planData.steps || !Array.isArray(planData.steps) || planData.steps.length === 0) {
          return null
        }

        const seenIds = new Set<string>()
        const rawSteps = planData.steps as Array<Record<string, unknown>>

        const steps = rawSteps.map((step, index) => {
          let id = typeof step.id === 'string' && step.id.trim() ? step.id.trim() : `step-${index + 1}`
          let suffix = 1
          const originalId = id
          while (seenIds.has(id)) {
            id = `${originalId}-dup${suffix++}`
          }
          seenIds.add(id)

          const validComplexity = new Set(['trivial', 'simple', 'medium', 'complex'])
          const complexity = String(step.estimatedComplexity || 'medium')
          return {
            id,
            title: String(step.title || `Step ${index + 1}`),
            description: String(step.description || ''),
            agentRole: String(step.agentRole || 'coder') as AgentRole,
            dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn.filter((d: unknown): d is string => typeof d === 'string') : [],
            estimatedComplexity: (validComplexity.has(complexity) ? complexity : 'medium') as PlanStep['estimatedComplexity'],
            requiredTools: Array.isArray(step.requiredTools) ? step.requiredTools.filter((t: unknown): t is string => typeof t === 'string') : [],
          }
        })

        for (const step of steps) {
          step.dependsOn = step.dependsOn.filter((depId: string) => {
            const exists = seenIds.has(depId)
            if (!exists) {
              console.warn(`[PlannerAgent] Step "${step.id}" depends on unknown step "${depId}", removing dangling reference`)
            }
            return exists
          })
          if (step.dependsOn.includes(step.id)) {
            console.warn(`[PlannerAgent] Step "${step.id}" depends on itself, removing self-reference`)
            step.dependsOn = step.dependsOn.filter((d: string) => d !== step.id)
          }
        }

        return {
          sessionId: task.sessionId,
          goal: planData.goal || task.title,
          steps,
          parallel: planData.parallel !== false,
          createdAt: Date.now(),
        }
      } catch {
        return null
      }
    }

    // Attempt 1: normal LLM call
    let result: string
    try {
      result = await this.executeTask(planTask)
    } catch (err) {
      console.error('[PlannerAgent] LLM call failed, using fallback plan:', err)
      return this.fallbackPlan(task)
    }

    const plan = parseResult(result)
    if (plan) return plan

    // Attempt 2: retry with stricter prompt
    console.warn('[PlannerAgent] First attempt returned invalid JSON, retrying...')
    try {
      const retryTask: Task = {
        ...planTask,
        description: `FAILED TO PARSE YOUR LAST RESPONSE.\n\nYou MUST output ONLY valid JSON. No markdown. No explanations. Just the JSON object. Start with { and end with }.\n\n${planTask.description}`,
      }
      result = await this.executeTask(retryTask)
    } catch (err) {
      console.error('[PlannerAgent] Retry LLM call failed, using fallback plan:', err)
      return this.fallbackPlan(task)
    }

    const retryPlan = parseResult(result)
    if (retryPlan) return retryPlan

    // Attempt 3: fallback plan
    console.warn('[PlannerAgent] Retry also failed, using fallback plan with raw response')
    return this.fallbackPlan(task)
  }

  private fallbackPlan(task: Task): ExecutionPlan {
    return {
      sessionId: task.sessionId,
      goal: task.title,
      steps: [
        {
          id: 'step-1',
          title: 'Research the codebase',
          description: `Read relevant files, search for patterns, and understand the project structure to complete: ${task.description}`,
          agentRole: 'researcher',
          dependsOn: [],
          estimatedComplexity: 'simple' as const,
          requiredTools: ['read_file', 'search_codebase', 'list_directory'],
        },
        {
          id: 'step-2',
          title: 'Implement the solution',
          description: task.description,
          agentRole: 'coder',
          dependsOn: ['step-1'],
          estimatedComplexity: 'medium' as const,
          requiredTools: ['read_file', 'write_file', 'search_codebase'],
        },
      ],
      parallel: false,
      createdAt: Date.now(),
    }
  }

  protected async buildTaskContext(task: Task): Promise<string> {
    const context: string[] = []
    
    if (task.context?.projectPath) {
      context.push(`Project path: ${task.context.projectPath}`)
    }
    
    if (task.context?.language) {
      context.push(`Primary language: ${task.context.language}`)
    }

    if (task.context?.specialistIndex) {
      context.push(`\n${task.context.specialistIndex}`)
    }
    
    return context.join('\n')
  }
}
