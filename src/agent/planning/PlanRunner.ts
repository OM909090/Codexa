// src/agent/planning/PlanRunner.ts
// Coordinates execution of a Plan: emits progress events, drives the Orchestrator
// for each step, and surfaces real-time status to the renderer.

import { EventEmitter } from 'eventemitter3'
import { Plan, PlanStep, planner } from './Planner'
import { Orchestrator } from '../core/Orchestrator'
import { EditorContext } from '../types'
import type { ModelInfo, ThinkingLevel } from '../../llm/types'
import { sessionManager } from '../../session/SessionManager'

export interface PlanRunnerEvents {
  plan_created: (plan: Plan) => void
  step_started: (planId: string, step: PlanStep) => void
  step_completed: (planId: string, step: PlanStep, result: string) => void
  step_failed: (planId: string, step: PlanStep, error: string) => void
  plan_completed: (planId: string) => void
  plan_failed: (planId: string, error: string) => void
}

export class PlanRunner extends EventEmitter<PlanRunnerEvents> {
  private plans = new Map<string, Plan>()

  async createPlan(
    task: string,
    model: ModelInfo,
    thinkingLevel: ThinkingLevel,
    conversationId?: string,
  ): Promise<Plan> {
    const plan = await planner.generatePlan(task, model, thinkingLevel)
    if (conversationId) plan.conversationId = conversationId
    this.plans.set(plan.id, plan)
    this.emit('plan_created', plan)
    return plan
  }

  getPlan(id: string): Plan | undefined {
    return this.plans.get(id)
  }

  listPlans(): Plan[] {
    return Array.from(this.plans.values())
  }

  /**
   * Execute a step in the shared session so the model has the full context of prior steps.
   * Falls back to a fresh session if the orchestrator's sessionId is null.
   */
  async executeStep(
    planId: string,
    stepId: string,
    orchestrator: Orchestrator,
    editorContext: EditorContext,
    projectContext: string,
  ): Promise<string> {
    const plan = this.plans.get(planId)
    if (!plan) throw new Error(`Plan not found: ${planId}`)
    const step = plan.steps.find((s) => s.id === stepId)
    if (!step) throw new Error(`Step not found: ${stepId}`)

    step.status = 'in_progress'
    step.startedAt = Date.now()
    this.emit('step_started', planId, step)

    let sessionId = plan.conversationId
    if (!sessionId) {
      const session = sessionManager.createSession(
        await this.resolveModelForPlan(plan),
        'none',
        `Plan: ${plan.title}`,
        undefined,
        editorContext.projectRoot,
      )
      sessionId = session.id
      plan.conversationId = sessionId
    }

    try {
      const prompt = planner.buildStepPrompt(step, projectContext)
      const task = await orchestrator.runTask(prompt, editorContext, sessionId)
      if (task.status === 'error') {
        step.status = 'failed'
        step.error = task.error
        step.completedAt = Date.now()
        this.emit('step_failed', planId, step, task.error ?? 'Unknown error')
        return task.error ?? ''
      }
      if (task.status === 'cancelled') {
        step.status = 'skipped'
        step.completedAt = Date.now()
        return ''
      }
      step.status = 'done'
      step.result = task.result
      step.completedAt = Date.now()
      this.emit('step_completed', planId, step, task.result ?? '')
      return task.result ?? ''
    } catch (err: any) {
      step.status = 'failed'
      const errMsg = err?.message ?? String(err)
      step.error = errMsg
      step.completedAt = Date.now()
      this.emit('step_failed', planId, step, errMsg)
      throw err
    }
  }

  async executeAll(
    planId: string,
    orchestrator: Orchestrator,
    editorContext: EditorContext,
    projectContext: string,
  ): Promise<void> {
    const plan = this.plans.get(planId)
    if (!plan) throw new Error(`Plan not found: ${planId}`)

    for (const step of plan.steps) {
      if (step.status === 'done' || step.status === 'skipped') continue
      try {
        await this.executeStep(planId, step.id, orchestrator, editorContext, projectContext)
      } catch (err: any) {
        this.emit('plan_failed', planId, err?.message ?? String(err))
        for (const remaining of plan.steps) {
          if (remaining.status !== 'done' && remaining.status !== 'skipped' && remaining.status !== 'failed') {
            remaining.status = 'skipped'
            remaining.completedAt = Date.now()
          }
        }
        return
      }
    }
    this.emit('plan_completed', planId)
  }

  updateStep(planId: string, stepId: string, patch: Partial<PlanStep>): PlanStep | null {
    const plan = this.plans.get(planId)
    if (!plan) return null
    const step = plan.steps.find((s) => s.id === stepId)
    if (!step) return null
    Object.assign(step, patch)
    return step
  }

  private async resolveModelForPlan(plan: Plan): Promise<ModelInfo> {
    const all = (await import('../../llm/LLMGateway')).llmGateway.getAllModels()
    for (const group of await all) {
      const found = group.models.find((m) => m.id === plan.model)
      if (found) return found
    }
    const first = (await all).flatMap((g) => g.models)[0]
    if (!first) {
      const { ANTHROPIC_MODELS } = await import('../../llm/providers/AnthropicProvider')
      return ANTHROPIC_MODELS[0]
    }
    return first
  }
}

export const planRunner = new PlanRunner()
