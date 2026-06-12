// src/agent/planning/Planner.ts
// Generates a structured plan from a user request using the LLM.

import { v4 as uuid } from 'uuid'
import { z } from 'zod'
import { llmGateway } from '../../llm/LLMGateway'
import type { ChatMessage, ModelInfo, ThinkingLevel } from '../../llm/types'
import { safeJsonParse } from '../../utils/helpers'

const PlanStepSchema = z.object({
  title: z.string().min(1).max(120),
  description: z.string().min(1).max(2000),
  toolHint: z.string().optional(),
})

const PlanSchema = z.object({
  title: z.string().min(1).max(120),
  summary: z.string().max(2000),
  steps: z.array(PlanStepSchema).min(1).max(20),
})

export interface PlanStep {
  id: string
  index: number
  title: string
  description: string
  toolHint?: string
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped'
  result?: string
  error?: string
  startedAt?: number
  completedAt?: number
}

export interface Plan {
  id: string
  title: string
  summary: string
  steps: PlanStep[]
  createdAt: number
  model: string
  conversationId?: string
}

const PLAN_PROMPT = `You are an expert software architect. The user will describe a coding task.

Respond with a STRICT JSON object (no prose, no markdown) of the shape:

{
  "title": "Short, action-oriented title (max 80 chars)",
  "summary": "2-3 sentence description of what the plan will accomplish",
  "steps": [
    { "title": "Step title (max 80 chars)", "description": "Detailed description of the step. Include specific file paths when relevant.", "toolHint": "optional tool name like read_file, write_file, run_command" }
  ]
}

Constraints:
- 2 to 12 steps
- Each step should be concrete and verifiable
- Order dependencies first (read files, search codebase) before mutations (write_file, run_command)
- Use "run_command" for build/test/lint steps
- Steps are executed sequentially; do not assume parallelism

User task: `

const EXECUTE_STEP_PROMPT = (step: PlanStep, projectContext: string) => `You are executing step ${step.index + 1} of a plan.

PLAN STEP:
- Title: ${step.title}
- Description: ${step.description}
${step.toolHint ? `- Suggested tool: ${step.toolHint}` : ''}

${projectContext ? `PROJECT CONTEXT:\n${projectContext}\n` : ''}
Execute this step using the available tools. When done, summarize what you accomplished.`

export class Planner {
  async generatePlan(
    task: string,
    model: ModelInfo,
    thinkingLevel: ThinkingLevel = 'none',
  ): Promise<Plan> {
    const text = await this.askForJson(PLAN_PROMPT + task, model, thinkingLevel)
    const parsed = safeJsonParse<unknown>(text)
    if (!parsed.ok) throw new Error(`Planner: ${parsed.error}`)
    const validated = PlanSchema.safeParse(parsed.value)
    if (!validated.success) {
      throw new Error(`Planner produced invalid plan: ${validated.error.issues.map((i) => i.message).join('; ')}`)
    }
    const plan: Plan = {
      id: uuid(),
      title: validated.data.title,
      summary: validated.data.summary,
      steps: validated.data.steps.map((s, i) => ({
        id: uuid(),
        index: i,
        title: s.title,
        description: s.description,
        toolHint: s.toolHint,
        status: 'pending' as const,
      })),
      createdAt: Date.now(),
      model: model.id,
    }
    return plan
  }

  buildStepPrompt(step: PlanStep, projectContext: string): string {
    return EXECUTE_STEP_PROMPT(step, projectContext)
  }

  private async askForJson(systemPrompt: string, model: ModelInfo, thinkingLevel: ThinkingLevel): Promise<string> {
    const request: { model: ModelInfo; messages: ChatMessage[]; systemPrompt: string; thinkingLevel: ThinkingLevel; maxOutputTokens: number; stream: false } = {
      model,
      systemPrompt,
      messages: [{
        id: uuid(), role: 'user', content: [{ type: 'text', text: '' }], rawText: '', timestamp: Date.now(),
      }],
      thinkingLevel,
      maxOutputTokens: 4096,
      stream: false,
    }
    let text = ''
    try {
      await llmGateway.chat(request, (event) => {
        if (event.type === 'text_delta' && event.delta) text += event.delta
      })
    } catch (err: any) {
      throw new Error(`Planner LLM call failed: ${err?.message ?? String(err)}`)
    }
    return text
  }
}

export const planner = new Planner()
