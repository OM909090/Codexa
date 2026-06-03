import { useAgentStore } from '@/stores/use-agent-store'
import { runAgentLoop } from './agent-engine'
import { executeOrchestratorTask, isMultiAgentAvailable, type TaskProgress } from './agent/api'

import { nextMessageId } from './message-id'

// Multi-agent mode toggle
let multiAgentMode = false

export function setMultiAgentMode(enabled: boolean) {
  multiAgentMode = enabled
}

export function getMultiAgentMode(): boolean {
  return multiAgentMode && isMultiAgentAvailable()
}

/**
 * Send a message through either single-agent or multi-agent orchestrator
 */
export async function sendAgentMessage(content: string) {
  const store = useAgentStore.getState()
  store.addAgentMessage({ id: nextMessageId(), role: 'user', content, type: 'chat', timestamp: Date.now() })

  if (getMultiAgentMode()) {
    await runMultiAgentTask(content)
  } else {
    await runSingleAgentTask(content)
  }
}

/**
 * Single-agent mode: run through the existing ReAct loop
 */
async function runSingleAgentTask(content: string) {
  const store = useAgentStore.getState()
  try {
    await runAgentLoop(content)
  } catch (err) {
    store.addAgentMessage({
      id: nextMessageId(), role: 'agent', type: 'done', timestamp: Date.now(),
      content: `Agent error: ${err instanceof Error ? err.message : 'Unknown error'}`,
    })
    store.setAgentState('done')
  }
}

/**
 * Multi-agent mode: orchestrate across specialist subagents
 */
async function runMultiAgentTask(content: string) {
  const store = useAgentStore.getState()
  store.setAgentState('thinking')

  // Add orchestrator start message
  store.addAgentMessage({
    id: nextMessageId(),
    role: 'agent',
    type: 'thinking',
    content: '🧠 Orchestrator activated — decomposing task into subtasks...',
    timestamp: Date.now(),
  })

  try {
    const task = await executeOrchestratorTask(content, (progress: TaskProgress) => {
      handleOrchestratorProgress(progress)
    })

    // Add final result
    if (task.status === 'completed') {
      store.addAgentMessage({
        id: nextMessageId(),
        role: 'agent',
        type: 'chat',
        content: task.finalResult || 'Task completed successfully!',
        timestamp: Date.now(),
      })
    } else if (task.status === 'failed') {
      const errorDetails = Array.from(task.errors.entries())
        .map(([stepId, error]) => `**Step ${stepId}:** ${error}`)
        .join('\n')
      store.addAgentMessage({
        id: nextMessageId(),
        role: 'agent',
        type: 'done',
        content: `❌ Task failed:\n\n${errorDetails || task.finalResult || 'Unknown error'}`,
        timestamp: Date.now(),
      })
    } else if (task.status === 'cancelled') {
      store.addAgentMessage({
        id: nextMessageId(),
        role: 'agent',
        type: 'done',
        content: '⏹️ Task cancelled by user.',
        timestamp: Date.now(),
      })
    }
  } catch (err) {
    store.addAgentMessage({
      id: nextMessageId(),
      role: 'agent',
      type: 'done',
      content: `Orchestrator error: ${err instanceof Error ? err.message : 'Unknown error'}`,
      timestamp: Date.now(),
    })
  } finally {
    store.setAgentState('done')
  }
}

/**
 * Handle progress updates from the orchestrator
 */
function handleOrchestratorProgress(progress: TaskProgress) {
  const store = useAgentStore.getState()

  // Always update orchestrator status in store for live UI (skip 'pending' — UI starts at idle)
  if (progress.status !== 'pending') {
    store.setOrchestratorStatus(progress.status)
  }
  store.setCurrentStep(progress.completedSteps)
  store.setTotalSteps(progress.totalSteps)

  const msg = progress.message || ''

  switch (progress.status) {
    case 'planning':
      store.setOrchestratorStatus('planning')
      store.addAgentMessage({
        id: nextMessageId(),
        role: 'agent',
        type: 'thinking',
        content: `📋 ${msg}`,
        timestamp: Date.now(),
      })
      break

    case 'executing':
      store.setOrchestratorStatus('executing')
      store.setAgentState('applying')
      // Only show step-level messages, not every tool call
      if (msg.startsWith('Executing:') || 
          msg.startsWith('Completed:') || 
          msg.startsWith('Failed:') ||
          msg.startsWith('Retrying:')) {
        const emoji = msg.startsWith('Completed') ? '✅' :
                      msg.startsWith('Failed') ? '❌' :
                      msg.startsWith('Retrying') ? '🔄' : '⚡'
        store.addAgentMessage({
          id: nextMessageId(),
          role: 'agent',
          type: 'thinking',
          content: `${emoji} ${msg} (${progress.completedSteps}/${progress.totalSteps})`,
          timestamp: Date.now(),
        })
      }
      break

    case 'completed':
      store.setOrchestratorStatus('completed')
      store.addAgentMessage({
        id: nextMessageId(),
        role: 'agent',
        type: 'done',
        content: `✅ ${msg}`,
        timestamp: Date.now(),
      })
      break

    case 'failed':
      store.setOrchestratorStatus('failed')
      store.addAgentMessage({
        id: nextMessageId(),
        role: 'agent',
        type: 'done',
        content: `❌ ${msg}`,
        timestamp: Date.now(),
      })
      break

    case 'cancelled':
      store.setOrchestratorStatus('cancelled')
      store.addAgentMessage({
        id: nextMessageId(),
        role: 'agent',
        type: 'done',
        content: `⏹️ ${msg}`,
        timestamp: Date.now(),
      })
      break
  }
}

export { saveAgentConfig, getAgentConfig, PROVIDERS, getProvider } from './agent-engine'
export { getProviderNames } from './providers'
