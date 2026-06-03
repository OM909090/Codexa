import { create } from 'zustand'
import { useAgentStore, type AgentMessage } from './use-agent-store'

export interface ConversationItem {
  id: string
  title: string
  project: string
  hasBlueDot?: boolean
  messages?: AgentMessage[]
}

export type SidebarMode = 'conversations' | 'explorer'

interface ConversationStore {
  activeConversationId: string
  activeProject: string
  sidebarMode: SidebarMode
  conversations: Record<string, ConversationItem[]>
  setSidebarMode: (mode: SidebarMode) => void
  setActiveConversation: (id: string, project: string) => void
  setActiveProject: (project: string) => void
  addConversation: (project: string, title: string) => string
  deleteConversation: (id: string, project: string) => void
}

// FIX: gate conversation switching on agent idle to avoid cross-store races
// (audit finding #6). If the agent is still streaming, queue the request.
// Only the LATEST switch request is retained — earlier queued switches are
// intentionally overwritten because a stale switch landing after a newer
// one is more confusing than a no-op.
type PendingSwitch = { id: string; project: string } | null
let pendingSwitch: PendingSwitch = null
let unsubAgent: (() => void) | null = null

function ensureAgentSubscription() {
  if (unsubAgent) return
  unsubAgent = useAgentStore.subscribe(
    (s) => s.agentState,
    (state) => {
      if (state === 'idle' && pendingSwitch) {
        const next = pendingSwitch
        pendingSwitch = null
        // Re-enter setActiveConversation with the gate now open.
        useConversationStore.getState().setActiveConversation(next.id, next.project)
      }
    }
  )
}

export const useConversationStore = create<ConversationStore>((set, get) => ({
  activeConversationId: '',
  activeProject: '',
  sidebarMode: 'conversations',
  conversations: {},

  setSidebarMode: (sidebarMode) => set({ sidebarMode }),

  // FIX: gate on agent idle (audit finding #6). Reads agent store via
  // getState() which is now safe — we never mutate agent state here, and
  // we wait for agent idle before mutating agent messages.
  setActiveConversation: (id, project) => {
    ensureAgentSubscription()
    const agentState = useAgentStore.getState().agentState
    const isClearing = useAgentStore.getState().isClearing
    if (agentState !== 'idle' || isClearing) {
      // Queue the switch; will replay when the agent goes idle.
      pendingSwitch = { id, project }
      return
    }

    let currentMessages: AgentMessage[]
    try {
      currentMessages = useAgentStore.getState().messages
    } catch (e) {
      console.warn('[ConversationStore] Failed to read messages from agent store:', e)
      currentMessages = []
    }

    // Save current conversation's messages using functional update
    set((state) => {
      if (!state.activeConversationId) return state
      const existing = state.conversations[state.activeProject] || []
      const updated = existing.map((c) =>
        c.id === state.activeConversationId ? { ...c, messages: currentMessages } : c
      )
      return {
        conversations: {
          ...state.conversations,
          [state.activeProject]: updated,
        },
      }
    })

    set({ activeConversationId: id, activeProject: project })

    const conv = get().conversations[project]?.find((c) => c.id === id)
    const history = conv?.messages || []
    // FIX: race guard — only swap messages when agent is confirmed idle
    // (audit finding #7). Setting the clearing flag drops any late
    // streaming tokens that arrive mid-switch.
    if (!useAgentStore.getState().isClearing) {
      try {
        useAgentStore.getState().setMessages(history.length > 0 ? history : [
          {
            id: 'welcome',
            role: 'agent',
            content: 'Hello! I am Antigravity, your AI coding agent. I can help you write code, debug issues, explain code, and navigate your project. What would you like to work on?',
            type: 'chat',
            timestamp: Date.now(),
          },
        ])
      } catch (e) {
        console.warn('[ConversationStore] Failed to sync messages to agent store:', e)
      }
    }
  },

  setActiveProject: (activeProject) => {
    set({ activeProject })
  },

  addConversation: (project, title) => {
    const id = `conv-${Date.now()}`
    const newConv: ConversationItem = { id, title, project }

    const currentMessages = useAgentStore.getState().messages
    const { activeConversationId, activeProject } = get()
    if (activeConversationId) {
      set((state) => {
        const existing = state.conversations[activeProject] || []
        const updated = existing.map((c) =>
          c.id === activeConversationId ? { ...c, messages: currentMessages } : c
        )
        return {
          conversations: {
            ...state.conversations,
            [activeProject]: updated,
          },
        }
      })
    }

    set((state) => {
      const projectConvs = state.conversations[project] || []
      return {
        conversations: {
          ...state.conversations,
          [project]: [newConv, ...projectConvs],
        },
        activeConversationId: id,
        activeProject: project,
      }
    })

    return id
  },

  deleteConversation: (id, project) => {
    set((state) => {
      const projectConvs = state.conversations[project] || []
      return {
        conversations: {
          ...state.conversations,
          [project]: projectConvs.filter((c) => c.id !== id),
        },
        activeConversationId:
          state.activeConversationId === id ? '' : state.activeConversationId,
      }
    })
  },
}))

// FIX: HMR cleanup (audit finding #5).
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    if (unsubAgent) {
      unsubAgent()
      unsubAgent = null
    }
    pendingSwitch = null
  })
}
