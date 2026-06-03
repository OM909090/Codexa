/**
 * AgentRegistry - Tracks all live SubAgent instances and their status
 * Based on AGENT_SYSTEM.md Section 7
 */

import { SubAgent, type AgentRole } from '@/lib/agent/subagent'

export interface AgentInfo {
  id: string
  role: AgentRole
  status: string
  currentTask?: string
  steps: number
  createdAt: number
  agent: SubAgent
}

export class AgentRegistry {
  private agents: Map<string, AgentInfo> = new Map()

  /**
   * Register a new agent
   */
  register(agent: SubAgent): void {
    const status = agent.getStatus()
    this.agents.set(agent.id, {
      id: agent.id,
      role: agent.role,
      status: status.status,
      currentTask: status.currentTask?.title,
      steps: status.steps,
      createdAt: Date.now(),
      agent,
    })
  }

  /**
   * Unregister an agent (after shutdown)
   */
  unregister(agentId: string): void {
    const info = this.agents.get(agentId)
    if (info) {
      info.agent.shutdown()
      this.agents.delete(agentId)
    }
  }

  /**
   * Get an agent by ID
   */
  get(agentId: string): SubAgent | undefined {
    return this.agents.get(agentId)?.agent
  }

  /**
   * Get agent info by ID (returns a copy to prevent mutation of stored state)
   */
  getInfo(agentId: string): AgentInfo | undefined {
    const info = this.agents.get(agentId)
    if (info) {
      const status = info.agent.getStatus()
      return { ...info, status: status.status, currentTask: status.currentTask?.title, steps: status.steps }
    }
    return undefined
  }

  /**
   * Get all registered agents (returns copies to prevent mutation)
   */
  getAll(): AgentInfo[] {
    const infos: AgentInfo[] = []
    for (const [, info] of this.agents) {
      const status = info.agent.getStatus()
      infos.push({ ...info, status: status.status, currentTask: status.currentTask?.title, steps: status.steps })
    }
    return infos
  }

  /**
   * Get agents by role
   */
  getByRole(role: AgentRole): AgentInfo[] {
    return this.getAll().filter(info => info.role === role)
  }

  /**
   * Get agents by status
   */
  getByStatus(status: string): AgentInfo[] {
    return this.getAll().filter(info => info.status === status)
  }

  /**
   * Get count of registered agents
   */
  count(): number {
    return this.agents.size
  }

  /**
   * Shutdown all registered agents
   */
  shutdownAll(): void {
    for (const [id, info] of this.agents) {
      try {
        info.agent.shutdown()
      } catch (error) {
        console.error(`[AgentRegistry] Error shutting down agent ${id}:`, error)
      }
    }
    this.agents.clear()
  }

  /**
   * Get summary statistics
   */
  getStats(): {
    total: number
    byRole: Record<AgentRole, number>
    byStatus: Record<string, number>
  } {
    const all = this.getAll()
    const byRole = {} as Record<AgentRole, number>
    const byStatus = {} as Record<string, number>

    for (const info of all) {
      byRole[info.role] = (byRole[info.role] || 0) + 1
      byStatus[info.status] = (byStatus[info.status] || 0) + 1
    }

    return {
      total: all.length,
      byRole,
      byStatus,
    }
  }
}

// Singleton registry instance
let registryInstance: AgentRegistry | null = null

export function getAgentRegistry(): AgentRegistry {
  if (!registryInstance) {
    registryInstance = new AgentRegistry()
  }
  return registryInstance
}
