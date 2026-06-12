import { create } from 'zustand'

export type AgentStatus = 'idle' | 'running' | 'done' | 'error' | 'cancelled'

export interface StreamToolCall {
  id: string
  name: string
  input: Record<string, unknown>
  result?: string
  isError?: boolean
  durationMs?: number
  startedAt: number
}

export interface AgentRuntimeState {
  status: AgentStatus
  currentThought: string
  currentAction: string
  currentCommand: string
  steps: StreamToolCall[]
  taskId: string | null
  lastError: string | null
  startedAt: number | null
  finishedAt: number | null
  pendingQuestion: { requestId: string; question: string; options: string[] } | null
  reset: () => void
  patch: (partial: Partial<Omit<AgentRuntimeState, 'reset' | 'patch'>>) => void
}

const INITIAL: Omit<AgentRuntimeState, 'reset' | 'patch'> = {
  status: 'idle',
  currentThought: '',
  currentAction: '',
  currentCommand: '',
  steps: [],
  taskId: null,
  lastError: null,
  startedAt: null,
  finishedAt: null,
  pendingQuestion: null,
}

export const useAgentRuntimeStore = create<AgentRuntimeState>((set) => ({
  ...INITIAL,
  reset: () => set({ ...INITIAL }),
  patch: (partial) => set((s) => ({ ...s, ...partial })),
}))
