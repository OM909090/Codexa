/**
 * AgentFactory - Creates the appropriate SubAgent instance for a given role
 * Supports both built-in roles (coder, planner, etc.) and dynamic specialist names
 * loaded from .md files via specialist-loader.
 */

import { v4 as uuidv4 } from 'uuid'
import { CoderAgent } from '@/lib/agent/agents/coder'
import { ResearchAgent } from '@/lib/agent/agents/researcher'
import { TesterAgent } from '@/lib/agent/agents/tester'
import { PlannerAgent } from '@/lib/agent/agents/planner'
import { ReviewAgent } from '@/lib/agent/agents/reviewer'
import { SubAgent, SpecialistAgent, mapClaudeTools, type AgentRole, type AgentConfig } from '@/lib/agent/subagent'

const BUILT_IN_ROLES = new Set(['coder', 'researcher', 'tester', 'planner', 'reviewer'])

export class AgentFactory {
  private defaultModel: string
  private projectPath: string

  constructor(defaultModel: string = 'claude-sonnet-4-20250514', projectPath: string = '.') {
    this.defaultModel = defaultModel
    this.projectPath = projectPath
  }

  /**
   * Create a new agent instance for the given role.
   * For built-in roles, returns the typed subclass.
   * For specialist names (e.g. "python-pro", "docker-expert"),
   * loads the .md prompt and returns a SpecialistAgent.
   */
  createAgent(role: AgentRole, options?: Partial<AgentConfig>): SubAgent {
    const config: AgentConfig = {
      id: uuidv4(),
      role,
      model: options?.model || this.defaultModel,
      maxSteps: options?.maxSteps || 30,
      maxTokensPerStep: options?.maxTokensPerStep || 8192,
      stepTimeoutMs: options?.stepTimeoutMs || 60000,
      taskTimeoutMs: options?.taskTimeoutMs || 600000,
      allowedTools: options?.allowedTools,
      forbiddenTools: options?.forbiddenTools || [],
      confirmBeforeWrite: options?.confirmBeforeWrite || false,
      parallelTools: options?.parallelTools || false,
      temperature: options?.temperature || 0.7,
      ...options,
    }

    if (BUILT_IN_ROLES.has(role)) {
      return this.createBuiltIn(role, config)
    }

    // Specialist: create with injected prompt if available, otherwise return a generic coder
    if (options?.injectedSystemPrompt && options?.injectedToolNames) {
      return new SpecialistAgent(config, options.injectedSystemPrompt, options.injectedToolNames)
    }

    // Fallback: specialist not loaded yet, return coder with the name
    console.warn(`[AgentFactory] Specialist "${role}" has no loaded prompt, falling back to coder`)
    return new CoderAgent({ ...config, role: 'coder' })
  }

  private createBuiltIn(role: string, config: AgentConfig): SubAgent {
    switch (role) {
      case 'coder':
        return new CoderAgent(config)
      case 'researcher':
        return new ResearchAgent(config)
      case 'tester':
        return new TesterAgent(config)
      case 'planner':
        return new PlannerAgent(config)
      case 'reviewer':
        return new ReviewAgent(config)
      default:
        throw new Error(`Unknown built-in role: ${role}`)
    }
  }

  /**
   * Create a specialist agent by loading its .md prompt dynamically.
   * Returns null if the specialist cannot be loaded.
   */
  async createSpecialist(
    name: string,
    systemPrompt: string,
    claudeTools: string,
    options?: Partial<AgentConfig>
  ): Promise<SpecialistAgent> {
    const config: AgentConfig = {
      id: uuidv4(),
      role: name,
      model: options?.model || this.defaultModel,
      maxSteps: options?.maxSteps || 30,
      maxTokensPerStep: options?.maxTokensPerStep || 8192,
      stepTimeoutMs: options?.stepTimeoutMs || 60000,
      taskTimeoutMs: options?.taskTimeoutMs || 600000,
      allowedTools: options?.allowedTools,
      forbiddenTools: options?.forbiddenTools || [],
      confirmBeforeWrite: options?.confirmBeforeWrite || false,
      parallelTools: options?.parallelTools || false,
      temperature: options?.temperature || 0.7,
      ...options,
    }

    const toolNames = mapClaudeTools(claudeTools)
    return new SpecialistAgent(config, systemPrompt, toolNames)
  }

  createPlanner(options?: Partial<AgentConfig>): PlannerAgent {
    return this.createAgent('planner', options) as PlannerAgent
  }

  createCoder(options?: Partial<AgentConfig>): CoderAgent {
    return this.createAgent('coder', options) as CoderAgent
  }

  createResearcher(options?: Partial<AgentConfig>): ResearchAgent {
    return this.createAgent('researcher', options) as ResearchAgent
  }

  createTester(options?: Partial<AgentConfig>): TesterAgent {
    return this.createAgent('tester', options) as TesterAgent
  }

  createReviewer(options?: Partial<AgentConfig>): ReviewAgent {
    return this.createAgent('reviewer', options) as ReviewAgent
  }

  setDefaultModel(model: string): void {
    this.defaultModel = model
  }

  setProjectPath(path: string): void {
    this.projectPath = path
  }
}

// Singleton factory instance
let factoryInstance: AgentFactory | null = null

export function getAgentFactory(): AgentFactory {
  if (!factoryInstance) {
    factoryInstance = new AgentFactory()
  }
  return factoryInstance
}
