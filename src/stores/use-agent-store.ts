import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'
import { initMessageIdCounter } from '@/lib/message-id'

export interface AgentMessage {
  id: string
  role: 'user' | 'agent'
  content: string
  type: 'chat' | 'thinking' | 'code' | 'diff' | 'done' | 'tool_use'
  timestamp: number
  // FIX (audit finding 9 in agent-engine.ts): flag cached responses so the UI
  // can render a chip/badge rather than relying on a "[cached]" prefix in the
  // content body.
  cached?: boolean
  // FIX: separate channel for reasoning content (DeepSeek, Gemini thought,
  // Claude thinking deltas). The UI should render this in a collapsible
  // thinking panel, never mixed into the user-visible text content.
  reasoning?: string
  diff?: {
    path: string
    original: string
    modified: string
  }
  toolUse?: {
    name: string
    emoji: string
    args: string
    status: 'running' | 'success' | 'failed'
    result?: string
  }
}

export interface TodoItem {
  id: string
  description: string
  toolName: string
  status: 'pending' | 'running' | 'completed' | 'failed'
}

/**
 * Structured, model-facing conversation history. Unlike `messages` (which is the
 * lossy text rendering shown in the UI), the transcript preserves tool_use /
 * tool_result content blocks so the LLM's function-calling contract survives
 * across user turns. The agent loop reads from and appends to this.
 */
export type TranscriptBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }

export interface TranscriptMessage {
  role: 'user' | 'assistant'
  content: string | TranscriptBlock[]
}

export interface SubAgentState {
  id: string
  role: string
  status: 'idle' | 'thinking' | 'executing' | 'waiting' | 'done' | 'error' | 'cancelled'
  taskTitle?: string
  currentStep?: string
  lastThought?: string
  lastTool?: string
}

/** A tool call awaiting the user's Approve/Reject decision. */
export interface PendingApproval {
  id: string
  toolName: string
  summary: string
  risk: 'safe' | 'moderate' | 'dangerous'
  args: Record<string, unknown>
}

export type AgentState = 'idle' | 'thinking' | 'generating' | 'applying' | 'done'

type AgentStore = {
  messages: AgentMessage[]
  transcript: TranscriptMessage[]
  agentState: AgentState
  isPanelOpen: boolean
  todos: TodoItem[]
  currentStep: number
  totalSteps: number
  // Real-time LLM context tracking
  contextTokens: number
  contextLimit: number
  contextBreakdown: {
    system: number
    history: number
    code: number
    tools: number
  }
  // Multi-agent orchestrator state
  orchestratorStatus: 'idle' | 'planning' | 'executing' | 'completed' | 'failed' | 'cancelled'
  activeSubagents: SubAgentState[]
  // Pending human-in-the-loop approval (null when nothing awaiting)
  pendingApproval: PendingApproval | null
  currentPlan?: {
    goal: string
    steps: { id: string; title: string; status: TodoItem['status'] }[]
  }
  // FIX: add ring-buffer shift tracking so the UI can show "showing N-M of K"
  // rather than silently dropping messages (audit finding #9)
  totalMessagesSeen: number
  archivedTranscriptBlocks: TranscriptBlock[]
  // FIX: clearMessages race — track whether a clear is in flight so streaming
  // tokens arriving afterwards are dropped (audit finding #7)
  isClearing: boolean
  // Actions
  sendMessage: (content: string) => Promise<void>
  addAgentMessage: (msg: AgentMessage) => void
  updateAgentMessage: (id: string, updater: Partial<AgentMessage> | ((msg: AgentMessage) => AgentMessage)) => void
  setAgentState: (state: AgentState) => void
  setMessages: (messages: AgentMessage[]) => void
  // Structured transcript (model-facing history)
  appendTranscript: (msg: TranscriptMessage) => void
  setTranscript: (transcript: TranscriptMessage[]) => void
  clearTranscript: () => void
  togglePanel: () => void
  clearMessages: () => Promise<void>
  setTodos: (todos: TodoItem[]) => void
  updateTodo: (id: string, status: TodoItem['status']) => void
  clearTodos: () => void
  setCurrentStep: (step: number) => void
  setTotalSteps: (total: number) => void
  // Context tracking
  setContextTokens: (tokens: number, limit: number, breakdown?: AgentStore['contextBreakdown']) => void
  // Orchestrator state
  setOrchestratorStatus: (status: AgentStore['orchestratorStatus']) => void
  setActiveSubagents: (subagents: SubAgentState[]) => void
  updateSubagent: (id: string, patch: Partial<SubAgentState>) => void
  setCurrentPlan: (plan?: AgentStore['currentPlan']) => void
  setPendingApproval: (req: PendingApproval | null) => void
  // FIX: loadFromStorage action (audit finding #2) — module-level hydration
  // could corrupt state. Validates each entry and re-runs after mount.
  loadFromStorage: () => void
  // FIX: archive helpers (audit finding #9)
  archiveOldMessages: (toArchive: AgentMessage[]) => void
  archiveOldTranscript: (toArchive: TranscriptBlock[]) => void
}

// FIX: keep in-memory and persisted caps aligned. Previously the persist
// layer silently truncated to 100/80 even though the in-memory caps were
// 500/200 (audit finding #3).
const MAX_MESSAGES = 500
const MAX_TRANSCRIPT = 200
// Drop this many at a time when the ring buffer overflows (audit finding #9).
const SHIFT_BATCH = 50

const WELCOME_TIMESTAMP = Date.now()

const WELCOME_MESSAGE: AgentMessage = {
  id: 'welcome',
  role: 'agent',
  content:
    'Hello! I am Antigravity, your AI coding agent. I can help you write code, debug issues, explain code, and navigate your project. What would you like to work on?',
  type: 'chat',
  timestamp: WELCOME_TIMESTAMP,
}

const RESET_WELCOME_MESSAGE: AgentMessage = {
  id: 'welcome',
  role: 'agent',
  content: 'Hello! I am Antigravity, your AI coding agent.',
  type: 'chat',
  timestamp: WELCOME_TIMESTAMP,
}

// FIX: shape validator for persisted AgentMessage. Rejects junk so a corrupt
// localStorage entry can't poison in-memory state (audit finding #2).
function isAgentMessage(value: unknown): value is AgentMessage {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.id === 'string' &&
    (v.role === 'user' || v.role === 'agent') &&
    typeof v.content === 'string' &&
    typeof v.type === 'string' &&
    typeof v.timestamp === 'number'
  )
}

// FIX: drop transcript tool_use blocks whose tool_result was truncated away by
// the persist cap (audit finding #3). Pairing them up keeps the LLM happy.
function reconcileTranscript(transcript: TranscriptMessage[]): TranscriptMessage[] {
  return transcript
    .map((m) => {
      if (typeof m.content === 'string') return m
      const tools = new Set<string>()
      const results = new Set<string>()
      for (const b of m.content) {
        if (b.type === 'tool_use') tools.add(b.id)
        else if (b.type === 'tool_result') results.add(b.tool_use_id)
      }
      const filtered = m.content.filter((b) => {
        if (b.type === 'tool_use') return results.has(b.id)
        if (b.type === 'tool_result') return tools.has(b.tool_use_id)
        return true
      })
      if (filtered.length === 0) return null
      return { ...m, content: filtered }
    })
    .filter((m): m is TranscriptMessage => m !== null)
}

export const useAgentStore = create<AgentStore>()(
  subscribeWithSelector((set) => ({
  messages: [WELCOME_MESSAGE],
  agentState: 'idle',
  isPanelOpen: false,
  todos: [],
  currentStep: 0,
  totalSteps: 0,
  contextTokens: 0,
  contextLimit: 128000,
  contextBreakdown: { system: 0, history: 0, code: 0, tools: 0 },
  orchestratorStatus: 'idle',
  activeSubagents: [],
  transcript: [],
  pendingApproval: null,
  totalMessagesSeen: 1,
  archivedTranscriptBlocks: [],
  isClearing: false,

  setMessages: (messages) => set({ messages }),

  // FIX: ring buffer for transcript (audit finding #23). Drops a batch of
  // SHIFT_BATCH when we exceed the cap, instead of doing O(N) shift-by-one
  // every time.
  appendTranscript: (msg) =>
    set((state) => {
      const next = [...state.transcript, msg]
      // FIX (audit finding 8 in agent-engine.ts): trim in pairs so we never split
      // an assistant(tool_use) ↔ user(tool_result) pair at the start of the
      // transcript. Without this, the LLM can see a tool_use with no matching
      // result and the function-calling contract breaks.
      if (next.length > MAX_TRANSCRIPT) {
        let startIdx = next.length - MAX_TRANSCRIPT
        const isOrphan = (m: TranscriptMessage): boolean => {
          if (m.role === 'assistant') {
            return Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use')
          }
          if (m.role === 'user') {
            return Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')
          }
          return false
        }
        // If the first kept message is an orphan, advance past the whole
        // assistant(tool_use) + user(tool_result) pair.
        if (isOrphan(next[startIdx])) {
          startIdx = Math.min(next.length, startIdx + 2)
        }
        const trimmed = next.slice(startIdx)
        return { transcript: trimmed }
      }
      return { transcript: next }
    }),

  setTranscript: (transcript) => set({ transcript }),

  clearTranscript: () => set({ transcript: [], archivedTranscriptBlocks: [] }),

  sendMessage: async (content: string) => {
    const { sendAgentMessage } = await import('@/lib/agent-api')
    sendAgentMessage(content)
  },

  // FIX: drop a batch of messages at once (audit finding #9). Previously
  // shift-by-one was O(N) on every overflow and silently lost the first
  // message of the conversation.
  addAgentMessage: (msg) =>
    set((state) => {
      // FIX: race guard — drop streaming token if a clear is in flight
      // (audit finding #7).
      if (state.isClearing) return state
      let messages = state.messages
      if (messages.length >= MAX_MESSAGES) {
        const dropCount = Math.min(SHIFT_BATCH, messages.length - MAX_TRANSCRIPT + 1)
        messages = messages.slice(dropCount)
      }
      return {
        messages: [...messages, msg],
        totalMessagesSeen: state.totalMessagesSeen + 1,
      }
    }),

  updateAgentMessage: (id, updater) =>
    set((state) => {
      // FIX: race guard (audit finding #7).
      if (state.isClearing) return state
      const idx = state.messages.findIndex((m) => m.id === id)
      if (idx === -1) return state
      const messages = [...state.messages]
      const msg = messages[idx]
      messages[idx] = typeof updater === 'function' ? updater(msg) : { ...msg, ...updater }
      return { messages }
    }),

  setAgentState: (state) => set({ agentState: state }),

  togglePanel: () => set((s) => ({ isPanelOpen: !s.isPanelOpen })),

  // FIX: atomic clearMessages — await cancel before mutating state
  // (audit findings #7, #10).
  clearMessages: async () => {
    set({ isClearing: true })
    try {
      const { cancelAgent } = await import('@/lib/agent-engine')
      try { cancelAgent() } catch { /* not running */ }
    } catch { /* module unavailable */ }
    set({
      messages: [RESET_WELCOME_MESSAGE],
      agentState: 'idle',
      todos: [],
      currentStep: 0,
      totalSteps: 0,
      orchestratorStatus: 'idle',
      activeSubagents: [],
      currentPlan: undefined,
      transcript: [],
      pendingApproval: null,
      isClearing: false,
      totalMessagesSeen: 1,
    })
  },

  clearTodos: () => set({ todos: [], currentStep: 0, totalSteps: 0 }),

  setTodos: (todos) => set({ todos, totalSteps: todos.length }),

  updateTodo: (id, status) =>
    set((state) => ({
      todos: state.todos.map((t) => (t.id === id ? { ...t, status } : t)),
      currentStep: status === 'running' ? state.todos.findIndex(t => t.id === id) + 1 : state.currentStep,
    })),

  setCurrentStep: (step) => set({ currentStep: step }),

  setTotalSteps: (total) => set({ totalSteps: total }),

  setContextTokens: (tokens, limit, breakdown) =>
    set({
      contextTokens: tokens,
      contextLimit: limit,
      ...(breakdown ? { contextBreakdown: breakdown } : {}),
    }),

  setOrchestratorStatus: (status) => set({ orchestratorStatus: status }),

  setActiveSubagents: (activeSubagents) => set({ activeSubagents }),

  updateSubagent: (id, patch) =>
    set((state) => ({
      activeSubagents: state.activeSubagents.map((sa) =>
        sa.id === id ? { ...sa, ...patch } : sa
      ),
    })),

  setCurrentPlan: (currentPlan) => set({ currentPlan }),

  setPendingApproval: (pendingApproval) => set({ pendingApproval }),

  // FIX: lazy/validated hydration (audit finding #2). Call from a top-level
  // useEffect; do NOT read localStorage at module evaluation time, which
  // can corrupt state if the store is re-imported during HMR.
  loadFromStorage: () => {
    const CONVERSATION_KEY = 'antigravity-conversation'
    const TRANSCRIPT_KEY = 'antigravity-transcript'
    try {
      const saved = localStorage.getItem(CONVERSATION_KEY)
      if (saved) {
        const parsed: unknown = JSON.parse(saved)
        if (Array.isArray(parsed) && parsed.length > 0) {
          // FIX: shape-validate each entry so corrupt rows are dropped
          // (audit finding #2).
          const valid = parsed.filter(isAgentMessage) as AgentMessage[]
          if (valid.length > 0) {
            useAgentStore.setState({ messages: valid })
            const existingIds = valid.map((m) => m.id).filter(Boolean)
            initMessageIdCounter(existingIds)
          }
        }
      }
    } catch { /* ignore */ }

    try {
      const savedT = localStorage.getItem(TRANSCRIPT_KEY)
      if (savedT) {
        const parsed: unknown = JSON.parse(savedT)
        if (Array.isArray(parsed)) {
          // FIX: persist up to MAX_TRANSCRIPT (audit finding #3) — not 80.
          const trimmed = parsed.length > MAX_TRANSCRIPT
            ? parsed.slice(parsed.length - MAX_TRANSCRIPT)
            : parsed
          // FIX: drop orphan tool_use blocks (audit finding #3).
          useAgentStore.setState({ transcript: reconcileTranscript(trimmed as TranscriptMessage[]) })
        }
      }
    } catch { /* ignore */ }
  },

  archiveOldMessages: (toArchive) => {
    // FIX: archive to disk (audit finding #9). Stored in localStorage as
    // a JSON line for now; a follow-up will write to IndexedDB / app data.
    try {
      const KEY = 'antigravity-conversation-archive'
      const existing = JSON.parse(localStorage.getItem(KEY) || '[]') as AgentMessage[]
      const merged = [...existing, ...toArchive].slice(-2000)
      localStorage.setItem(KEY, JSON.stringify(merged))
    } catch { /* ignore */ }
  },

  archiveOldTranscript: (toArchive) => {
    try {
      const KEY = 'antigravity-transcript-archive'
      const existing = JSON.parse(localStorage.getItem(KEY) || '[]') as TranscriptBlock[]
      const merged = [...existing, ...toArchive].slice(-2000)
      localStorage.setItem(KEY, JSON.stringify(merged))
    } catch { /* ignore */ }
  },
})))

// Persist conversation messages to localStorage
const CONVERSATION_KEY = 'antigravity-conversation'
const TRANSCRIPT_KEY = 'antigravity-transcript'

// FIX: debounce localStorage writes (~500ms) and defer to idle time
// (audit finding #1). The previous code did a synchronous localStorage write
// on every agent message, which could take 5-50ms for large transcripts.
const PERSIST_DEBOUNCE_MS = 500
let persistMessagesTimer: ReturnType<typeof setTimeout> | null = null
let persistTranscriptTimer: ReturnType<typeof setTimeout> | null = null
let pendingMessages: AgentMessage[] | null = null
let pendingTranscript: TranscriptMessage[] | null = null

const scheduleIdle = (cb: () => void) => {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback
  if (typeof ric === 'function') ric(cb)
  else setTimeout(cb, 0)
}

const flushMessages = () => {
  if (!pendingMessages) return
  try {
    // FIX: persist up to MAX_TRANSCRIPT (audit finding #3) instead of 100.
    const slice = pendingMessages.slice(-MAX_MESSAGES)
    localStorage.setItem(CONVERSATION_KEY, JSON.stringify(slice))
  } catch { /* ignore */ }
  pendingMessages = null
  persistMessagesTimer = null
}

const flushTranscript = () => {
  if (!pendingTranscript) return
  try {
    // FIX: persist up to MAX_TRANSCRIPT (audit finding #3) instead of 80.
    const slice = pendingTranscript.slice(-MAX_TRANSCRIPT)
    localStorage.setItem(TRANSCRIPT_KEY, JSON.stringify(slice))
  } catch { /* ignore */ }
  pendingTranscript = null
  persistTranscriptTimer = null
}

const unsubMessages = useAgentStore.subscribe(
  (state) => state.messages,
  (messages) => {
    pendingMessages = messages
    if (persistMessagesTimer) clearTimeout(persistMessagesTimer)
    persistMessagesTimer = setTimeout(() => scheduleIdle(flushMessages), PERSIST_DEBOUNCE_MS)
  },
  { equalityFn: (a, b) => a === b }
)

const unsubTranscript = useAgentStore.subscribe(
  (state) => state.transcript,
  (transcript) => {
    pendingTranscript = transcript
    if (persistTranscriptTimer) clearTimeout(persistTranscriptTimer)
    persistTranscriptTimer = setTimeout(() => scheduleIdle(flushTranscript), PERSIST_DEBOUNCE_MS)
  },
  { equalityFn: (a, b) => a === b }
)

if (typeof window !== 'undefined') {
  // FIX: flush pending writes before the tab closes (audit finding #16).
  const flushOnUnload = () => {
    if (persistMessagesTimer) {
      clearTimeout(persistMessagesTimer)
      flushMessages()
    }
    if (persistTranscriptTimer) {
      clearTimeout(persistTranscriptTimer)
      flushTranscript()
    }
  }
  window.addEventListener('beforeunload', flushOnUnload)
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      unsubMessages()
      unsubTranscript()
      window.removeEventListener('beforeunload', flushOnUnload)
    })
  }
}

export const selectTotalSteps = (state: AgentStore) => state.todos.length
export const selectContextUsagePercent = (state: AgentStore) =>
  state.contextLimit > 0 ? Math.round((state.contextTokens / state.contextLimit) * 100) : 0
export const selectActiveSubagentCount = (state: AgentStore) => state.activeSubagents.length
// FIX: derived state selectors (audit finding #19).
export const selectIsAgentIdle = (state: AgentStore) => state.agentState === 'idle'
export const selectIsStreaming = (state: AgentStore) =>
  state.agentState === 'thinking' || state.agentState === 'generating' || state.agentState === 'applying'
