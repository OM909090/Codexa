/**
 * SubAgentManager - Centralized lifecycle, telemetry, and event coordination
 * for all running SubAgents in the system.
 *
 * Sits on top of AgentRegistry and provides:
 *   - Live observable state of every active agent (status, tokens, cost, steps)
 *   - Aggregated telemetry across all agents in a session
 *   - Event subscriptions (UI panels can react to agent lifecycle changes)
 *   - Thread-safe lifecycle management (register / start / cancel / shutdown)
 *
 * This is what the Orchestrator and the Subagent Inspector UI both consume.
 */

import { SubAgent, type AgentRole } from '@/lib/agent/subagent'
import { getAgentRegistry } from '@/lib/agent/registry/agent-registry'
import { globalMessageBus, type AgentMessage } from '@/lib/agent/bus'

/* ------------------------------------------------------------------ *
 * Telemetry types
 * ------------------------------------------------------------------ */

export interface AgentTelemetry {
  agentId: string
  role: AgentRole
  status: AgentLifecycleStatus
  taskTitle?: string
  parentAgentId?: string

  // Counters
  steps: number
  toolCalls: number
  toolFailures: number
  inputTokens: number
  outputTokens: number
  estimatedCostUsd: number

  // Timing
  createdAt: number
  startedAt?: number
  finishedAt?: number
  lastActivityAt: number
  durationMs: number

  // Latest activity (for UI live-feed)
  lastThought?: string
  lastTool?: string
  lastError?: string
}

export type AgentLifecycleStatus =
  | 'spawned'
  | 'thinking'
  | 'executing'
  | 'waiting'
  | 'done'
  | 'error'
  | 'cancelled'

export interface SubAgentEvent {
  type:
    | 'agent:spawned'
    | 'agent:status'
    | 'agent:thought'
    | 'agent:tool_call'
    | 'agent:tool_result'
    | 'agent:done'
    | 'agent:error'
    | 'agent:terminated'
  agentId: string
  role: AgentRole
  timestamp: number
  data?: Record<string, unknown>
}

type EventListener = (event: SubAgentEvent) => void

/* ------------------------------------------------------------------ *
 * Cost model
 * ------------------------------------------------------------------ */

interface ModelPricing {
  inputPerMTok: number
  outputPerMTok: number
}

const PRICING: Record<string, ModelPricing> = {
  'claude-sonnet-4': { inputPerMTok: 3, outputPerMTok: 15 },
  'claude-haiku-4': { inputPerMTok: 0.25, outputPerMTok: 1.25 },
  'claude-opus-4': { inputPerMTok: 15, outputPerMTok: 75 },
  'gpt-4o': { inputPerMTok: 2.5, outputPerMTok: 10 },
  'gpt-4o-mini': { inputPerMTok: 0.15, outputPerMTok: 0.6 },
  'o3-mini': { inputPerMTok: 1.1, outputPerMTok: 4.4 },
  'gemini-2.5-pro': { inputPerMTok: 1.25, outputPerMTok: 10 },
  'gemini-2.5-flash': { inputPerMTok: 0.075, outputPerMTok: 0.3 },
  'deepseek-chat': { inputPerMTok: 0.14, outputPerMTok: 0.28 },
}

function pricingFor(model: string | undefined): ModelPricing {
  if (!model) return { inputPerMTok: 1, outputPerMTok: 3 }
  const lower = model.toLowerCase()
  for (const [k, v] of Object.entries(PRICING)) {
    if (lower.includes(k)) return v
  }
  return { inputPerMTok: 1, outputPerMTok: 3 }
}

/* ------------------------------------------------------------------ *
 * SubAgentManager
 * ------------------------------------------------------------------ */

export class SubAgentManager {
  private telemetry: Map<string, AgentTelemetry> = new Map()
  private listeners: Set<EventListener> = new Set()
  private busUnsubscribe: (() => void) | null = null

  constructor() {
    this.attachToMessageBus()
  }

  /* ---------- registration ---------- */

  /**
   * Track a newly spawned subagent.
   * Idempotent: re-registering the same agent returns the existing telemetry.
   */
  trackAgent(agent: SubAgent, opts?: { taskTitle?: string; parentAgentId?: string }): AgentTelemetry {
    const existing = this.telemetry.get(agent.id)
    if (existing) return existing

    const tele: AgentTelemetry = {
      agentId: agent.id,
      role: agent.role,
      status: 'spawned',
      taskTitle: opts?.taskTitle,
      parentAgentId: opts?.parentAgentId,
      steps: 0,
      toolCalls: 0,
      toolFailures: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      durationMs: 0,
    }

    this.telemetry.set(agent.id, tele)
    getAgentRegistry().register(agent)
    this.emit({
      type: 'agent:spawned',
      agentId: agent.id,
      role: agent.role,
      timestamp: Date.now(),
      data: { taskTitle: opts?.taskTitle },
    })
    return tele
  }

  /**
   * Mark an agent as having started executing a task.
   */
  markStarted(agentId: string, taskTitle?: string): void {
    const t = this.telemetry.get(agentId)
    if (!t) return
    t.startedAt = Date.now()
    t.status = 'thinking'
    if (taskTitle) t.taskTitle = taskTitle
    this.touch(agentId)
    this.emitStatus(agentId)
  }

  /**
   * Mark an agent as finished. Keeps the telemetry record around for inspection.
   *
   * FIX #16: no-op if the agent is already in a terminal state. Previously,
   * the bus listener fired `task:complete`/`task:failed` after the orchestrator
   * had already called markFinished manually, which emitted a duplicate
   * `agent:done`/`agent:error` event to UI subscribers.
   */
  markFinished(agentId: string, status: 'done' | 'error' | 'cancelled', error?: string): void {
    const t = this.telemetry.get(agentId)
    if (!t) return
    // FIX #16: terminal states are absorbing — refuse a second transition.
    if (t.status === 'done' || t.status === 'error' || t.status === 'cancelled') {
      return
    }
    t.status = status
    t.finishedAt = Date.now()
    t.durationMs = t.finishedAt - (t.startedAt ?? t.createdAt)
    if (error) t.lastError = error
    this.emit({
      type: status === 'error' ? 'agent:error' : 'agent:done',
      agentId,
      role: t.role,
      timestamp: Date.now(),
      data: { error, status },
    })
    this.emitStatus(agentId)
  }

  /**
   * Untrack an agent — usually called after a brief retention window so the UI
   * can still display the final state.
   */
  untrack(agentId: string, immediate = false): void {
    const t = this.telemetry.get(agentId)
    if (!t) return
    const remove = () => {
      this.telemetry.delete(agentId)
      getAgentRegistry().unregister(agentId)
      this.emit({
        type: 'agent:terminated',
        agentId,
        role: t.role,
        timestamp: Date.now(),
      })
    }
    if (immediate) remove()
    else setTimeout(remove, 5000) // keep last state visible for 5s
  }

  /* ---------- queries ---------- */

  getTelemetry(agentId: string): AgentTelemetry | undefined {
    const t = this.telemetry.get(agentId)
    if (!t) return undefined
    // Update durationMs live for active agents
    if (!t.finishedAt) t.durationMs = Date.now() - (t.startedAt ?? t.createdAt)
    return { ...t }
  }

  getAll(): AgentTelemetry[] {
    return Array.from(this.telemetry.values()).map((t) => ({
      ...t,
      durationMs: t.finishedAt ? t.durationMs : Date.now() - (t.startedAt ?? t.createdAt),
    }))
  }

  getActive(): AgentTelemetry[] {
    return this.getAll().filter(
      (t) => t.status !== 'done' && t.status !== 'error' && t.status !== 'cancelled'
    )
  }

  /**
   * Aggregate telemetry across every tracked subagent.
   */
  getAggregateStats(): {
    total: number
    active: number
    completed: number
    failed: number
    totalSteps: number
    totalToolCalls: number
    totalInputTokens: number
    totalOutputTokens: number
    totalCostUsd: number
  } {
    let active = 0,
      completed = 0,
      failed = 0,
      steps = 0,
      tools = 0,
      inputTok = 0,
      outputTok = 0,
      cost = 0
    for (const t of this.telemetry.values()) {
      if (t.status === 'done') completed++
      else if (t.status === 'error' || t.status === 'cancelled') failed++
      else active++
      steps += t.steps
      tools += t.toolCalls
      inputTok += t.inputTokens
      outputTok += t.outputTokens
      cost += t.estimatedCostUsd
    }
    return {
      total: this.telemetry.size,
      active,
      completed,
      failed,
      totalSteps: steps,
      totalToolCalls: tools,
      totalInputTokens: inputTok,
      totalOutputTokens: outputTok,
      totalCostUsd: cost,
    }
  }

  /* ---------- control ---------- */

  /**
   * Cancel a single tracked agent.
   */
  cancel(agentId: string): void {
    const agent = getAgentRegistry().get(agentId)
    if (agent) agent.cancel()
    this.markFinished(agentId, 'cancelled')
  }

  /**
   * Cancel every active agent.
   */
  cancelAll(): void {
    for (const t of this.getActive()) this.cancel(t.agentId)
  }

  /* ---------- events ---------- */

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(ev: SubAgentEvent): void {
    for (const l of this.listeners) {
      try {
        l(ev)
      } catch (err) {
        console.error('[SubAgentManager] listener error:', err)
      }
    }
  }

  private emitStatus(agentId: string): void {
    const t = this.telemetry.get(agentId)
    if (!t) return
    this.emit({
      type: 'agent:status',
      agentId,
      role: t.role,
      timestamp: Date.now(),
      data: { status: t.status, telemetry: { ...t } },
    })
  }

  /* ---------- internal: bus listener ---------- */

  private attachToMessageBus(): void {
    if (this.busUnsubscribe) return
    this.busUnsubscribe = globalMessageBus.subscribe('*', (msg) => this.handleBusMessage(msg))
  }

  private handleBusMessage(msg: AgentMessage): void {
    const agentId = msg.fromAgent
    const t = this.telemetry.get(agentId)
    if (!t) return

    switch (msg.type) {
      case 'agent:thought': {
        t.steps++
        const text = String(msg.payload.text ?? '')
        t.lastThought = text.length > 200 ? text.slice(0, 200) + '…' : text
        t.status = 'thinking'

        const inT = Number(msg.payload.inputTokens ?? 0)
        const outT = Number(msg.payload.outputTokens ?? 0)
        if (inT) t.inputTokens += inT
        if (outT) t.outputTokens += outT
        if (inT || outT) {
          const model = String(msg.payload.model ?? '')
          const p = pricingFor(model)
          t.estimatedCostUsd += (inT * p.inputPerMTok + outT * p.outputPerMTok) / 1_000_000
        }

        this.touch(agentId)
        this.emit({
          type: 'agent:thought',
          agentId,
          role: t.role,
          timestamp: msg.timestamp,
          data: { text, stepNumber: msg.payload.stepNumber },
        })
        this.emitStatus(agentId)
        break
      }

      case 'agent:tool_call': {
        t.toolCalls++
        t.lastTool = String(msg.payload.toolName ?? '')
        t.status = 'executing'
        this.touch(agentId)
        this.emit({
          type: 'agent:tool_call',
          agentId,
          role: t.role,
          timestamp: msg.timestamp,
          data: msg.payload,
        })
        this.emitStatus(agentId)
        break
      }

      case 'agent:tool_result': {
        const success = Boolean(msg.payload.success)
        if (!success) t.toolFailures++
        t.status = 'thinking'
        this.touch(agentId)
        this.emit({
          type: 'agent:tool_result',
          agentId,
          role: t.role,
          timestamp: msg.timestamp,
          data: msg.payload,
        })
        this.emitStatus(agentId)
        break
      }

      case 'task:complete': {
        this.markFinished(agentId, 'done')
        break
      }

      case 'task:failed': {
        this.markFinished(agentId, 'error', String(msg.payload.error ?? ''))
        break
      }
    }
  }

  private touch(agentId: string): void {
    const t = this.telemetry.get(agentId)
    if (!t) return
    t.lastActivityAt = Date.now()
  }

  /* ---------- shutdown ---------- */

  shutdown(): void {
    this.cancelAll()
    if (this.busUnsubscribe) {
      this.busUnsubscribe()
      this.busUnsubscribe = null
    }
    this.listeners.clear()
    this.telemetry.clear()
  }
}

/* ------------------------------------------------------------------ *
 * Singleton
 * ------------------------------------------------------------------ */

let instance: SubAgentManager | null = null

export function getSubAgentManager(): SubAgentManager {
  if (!instance) instance = new SubAgentManager()
  return instance
}
