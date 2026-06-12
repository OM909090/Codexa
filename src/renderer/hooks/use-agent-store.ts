import { useAgentRuntimeStore } from '../../store/agentRuntimeStore'
import { useSessionStore } from '../../store/sessionStore'
import {
  runTask,
  runChat,
  cancelTask,
  cancelChat,
  answerQuestion,
  setAgentApiKey,
} from '../agentActions'

export type { AgentStatus, StreamToolCall } from '../../store/agentRuntimeStore'

/** @deprecated Prefer `useAgentRuntimeStore` selectors — this hook re-renders on any agent field change. */
export function useAgentStore() {
  const status = useAgentRuntimeStore((s) => s.status)
  const currentThought = useAgentRuntimeStore((s) => s.currentThought)
  const currentAction = useAgentRuntimeStore((s) => s.currentAction)
  const currentCommand = useAgentRuntimeStore((s) => s.currentCommand)
  const steps = useAgentRuntimeStore((s) => s.steps)
  const taskId = useAgentRuntimeStore((s) => s.taskId)
  const lastError = useAgentRuntimeStore((s) => s.lastError)
  const startedAt = useAgentRuntimeStore((s) => s.startedAt)
  const finishedAt = useAgentRuntimeStore((s) => s.finishedAt)
  const pendingQuestion = useAgentRuntimeStore((s) => s.pendingQuestion)
  const isStreaming = useSessionStore((s) => s.isStreaming)

  return {
    status,
    currentThought,
    currentAction,
    currentCommand,
    steps,
    taskId,
    lastError,
    startedAt,
    finishedAt,
    pendingQuestion,
    isStreaming,
    runTask,
    cancelTask,
    runChat,
    cancelChat,
    setAgentApiKey,
    answerQuestion,
  }
}
