/**
 * OrchestratorAPI - High-level interface for the multi-agent system
 * This is what the UI (agent-panel.tsx) calls to execute complex tasks
 */

import { Orchestrator, type TaskProgress, type OrchestratorTask } from '@/lib/agent/orchestrator'
import { getAgentConfig, getCurrentApiKey } from '@/lib/agent-engine'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { v4 as uuidv4 } from 'uuid'
import { endSessionMemory } from '@/lib/agent/memory'

export type { TaskProgress } from '@/lib/agent/orchestrator'

export interface OrchestratorSession {
  id: string
  orchestrator: Orchestrator
  projectPath: string
  createdAt: number
  active: boolean
}

class OrchestratorManager {
  private sessions: Map<string, OrchestratorSession> = new Map()
  private currentSessionId: string | null = null
  private taskQueues = new Map<string, Promise<OrchestratorTask>>()

  /**
   * Create a new orchestrator session
   */
  createSession(projectPath?: string): OrchestratorSession {
    const config = getAgentConfig()
    const path = projectPath || useFileTreeStore.getState().rootPath || '.'
    const sessionId = uuidv4()

    const orchestrator = new Orchestrator(sessionId, path, config.model)
    
    const session: OrchestratorSession = {
      id: sessionId,
      orchestrator,
      projectPath: path,
      createdAt: Date.now(),
      active: true,
    }

    this.sessions.set(sessionId, session)
    this.currentSessionId = sessionId

    console.log(`[OrchestratorAPI] Created session ${sessionId} for project ${path}`)
    return session
  }

  /**
   * Get current active session or create one
   */
  getOrCreateSession(projectPath?: string): OrchestratorSession {
    if (this.currentSessionId) {
      const session = this.sessions.get(this.currentSessionId)
      if (session?.active) {
        return session
      }
    }
    return this.createSession(projectPath)
  }

  /**
   * Execute a complex task using the multi-agent system
   */
  async executeTask(
    userRequest: string,
    onProgress?: (progress: TaskProgress) => void,
    projectPath?: string
  ): Promise<OrchestratorTask> {
    const session = this.getOrCreateSession(projectPath)
    const { orchestrator } = session
    const sessionId = session.id

    const runTask = async () => {
      // Subscribe to progress updates
      let unsubscribe: (() => void) | null = null
      if (onProgress) {
        unsubscribe = orchestrator.onProgress(onProgress)
      }

      try {
        // Submit task to orchestrator
        const task = await orchestrator.submitTask(userRequest)
        return task
      } finally {
        // Cleanup progress subscription
        if (unsubscribe) {
          unsubscribe()
        }
      }
    }

    // Queue per session to prevent concurrent task submission corruption
    const prev: Promise<OrchestratorTask> = this.taskQueues.get(sessionId) ?? Promise.resolve({ id: '', sessionId: '', userRequest: '', projectPath: '', status: 'pending', stepResults: new Map(), errors: new Map(), createdAt: 0 } as OrchestratorTask)
    const next: Promise<OrchestratorTask> = prev.then(() => runTask(), () => runTask())
    this.taskQueues.set(sessionId, next)
    return next
  }

  /**
   * Cancel the current task
   */
  async cancelTask(taskId: string): Promise<void> {
    for (const [, session] of this.sessions) {
      if (session.active) {
        await session.orchestrator.cancelTask(taskId)
        break
      }
    }
  }

  /**
   * Cancel all running tasks
   */
  async cancelAllTasks(): Promise<void> {
    for (const [, session] of this.sessions) {
      if (session.active) {
        const tasks = session.orchestrator.getAllTasks()
        for (const task of tasks) {
          if (task.status === 'executing' || task.status === 'planning') {
            await session.orchestrator.cancelTask(task.id)
          }
        }
      }
    }
  }

  /**
   * Get task history
   */
  getTaskHistory(): OrchestratorTask[] {
    const allTasks: OrchestratorTask[] = []
    for (const [, session] of this.sessions) {
      allTasks.push(...session.orchestrator.getAllTasks())
    }
    return allTasks.sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * Get active sessions
   */
  getActiveSessions(): OrchestratorSession[] {
    return Array.from(this.sessions.values()).filter(s => s.active)
  }

  /**
   * Close a session
   */
  closeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session) {
      session.active = false
      session.orchestrator.shutdown()
      this.sessions.delete(sessionId)
      endSessionMemory(sessionId)
      
      if (this.currentSessionId === sessionId) {
        this.currentSessionId = null
      }
    }
  }

  /**
   * Shutdown all sessions
   */
  shutdown(): void {
    for (const [sessionId] of this.sessions) {
      this.closeSession(sessionId)
    }
    this.sessions.clear()
    this.currentSessionId = null
  }
}

// Singleton instance
let managerInstance: OrchestratorManager | null = null

export function getOrchestratorManager(): OrchestratorManager {
  if (!managerInstance) {
    managerInstance = new OrchestratorManager()
  }
  return managerInstance
}

/**
 * Convenience function: Execute a task with multi-agent orchestration
 */
export async function executeOrchestratorTask(
  userRequest: string,
  onProgress?: (progress: TaskProgress) => void
): Promise<OrchestratorTask> {
  const manager = getOrchestratorManager()
  return manager.executeTask(userRequest, onProgress)
}

/**
 * Convenience function: Check if multi-agent mode is available
 */
export function isMultiAgentAvailable(): boolean {
  const config = getAgentConfig()
  const apiKey = getCurrentApiKey()
  return !!(config.provider && apiKey)
}

/**
 * Convenience function: Cancel all running orchestrator tasks. Called by the
 * single entry-point cancel (cancelAgent) so the Stop button works in BOTH
 * single-agent and multi-agent modes.
 */
export function cancelAllOrchestratorTasks(): void {
  getOrchestratorManager().cancelAllTasks().catch((err) => {
    console.warn('[OrchestratorAPI] cancelAllTasks failed:', err)
  })
}
