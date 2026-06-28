import type { ToolDefinition } from '../../types'
import { randomUUID } from 'node:crypto'

/**
 * `propose_plan` — captures a numbered plan as structured data the UI can
 * render as a sticky "Plan" card with [Approve / Edit] controls. The plan is
 * also surfaced as a `plan` AgentEvent by the Orchestrator (see hooks).
 */
export function createPlanTool(): ToolDefinition {
  return {
    name: 'propose_plan',
    description:
      'Surface a numbered plan to the user before executing it. Use this when a task ' +
      'will touch more than one file or concept. Output: a single JSON object with a ' +
      'planId and steps array. After the user approves, continue executing the steps. ' +
      'Keep each step to one short line.',
    inputSchema: {
      type: 'object',
      properties: {
        planId: { type: 'string', description: 'Optional client-side plan id. A uuid is generated if omitted.' },
        steps: { type: 'array', items: { type: 'string' }, description: 'Ordered list of step descriptions' }
      },
      required: ['steps']
    },
    async execute(input) {
      const steps = Array.isArray(input.steps) ? (input.steps as unknown[]).map((s) => String(s)) : []
      if (steps.length === 0) return { text: 'Error: steps must be a non-empty array', isError: true }
      if (steps.length > 20) return { text: `Error: too many steps (${steps.length}, max 20)`, isError: true }
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!
        if (step.length > 500) {
          return { text: `Error: step ${i + 1} too long (${step.length} chars, max 500)`, isError: true }
        }
      }
      const planId = String(input.planId ?? randomUUID())
      const data = { planId, steps }
      return { text: JSON.stringify(data), meta: { planId, steps } }
    }
  }
}

/**
 * `set_todos` — updates the running todo checklist. The Orchestrator emits a
 * `todo` event when this is called, so the UI re-renders the checklist live.
 */
export function createSetTodosTool(): ToolDefinition {
  return {
    name: 'set_todos',
    description:
      'Update the structured todo list shown in the agent panel. Use this to track ' +
      'progress through a multi-step task. The list replaces the previous one. ' +
      'Items: { id, text, status: "pending" | "in_progress" | "done" }.',
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              text: { type: 'string' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'done'] }
            }
          }
        }
      },
      required: ['todos']
    },
    async execute(input) {
      const todos = Array.isArray(input.todos) ? (input.todos as Array<Record<string, unknown>>).map((t) => ({
        id: String(t.id ?? randomUUID()),
        text: String(t.text ?? ''),
        status: (['pending', 'in_progress', 'done'] as const).includes(t.status as never) ? (t.status as 'pending' | 'in_progress' | 'done') : 'pending'
      })) : []
      if (todos.length === 0) return { text: 'Error: todos must be a non-empty array', isError: true }
      return { text: JSON.stringify({ todos }), meta: { todos } }
    }
  }
}
