import { create } from 'zustand'
import { ChatSession, ModelInfo, ThinkingLevel, ChatMessage } from '../llm/types'
import type { ContextWindowState } from '../session/ContextWindow'

interface SessionStore {
  sessions: ChatSession[]
  activeSession: ChatSession | null
  contextWindowState: ContextWindowState | null
  isStreaming: boolean
  availableModels: ModelInfo[]

  setSessions: (sessions: ChatSession[]) => void
  setActiveSession: (session: ChatSession | null) => void
  setContextWindowState: (state: ContextWindowState | null) => void
  setStreaming: (v: boolean) => void
  setAvailableModels: (models: ModelInfo[]) => void

  updateSession: (id: string, updates: Partial<ChatSession>) => void
  addMessage: (sessionId: string, message: ChatMessage) => void

  switchModel: (sessionId: string, model: ModelInfo, thinkingLevel?: ThinkingLevel) => void
  switchThinkingLevel: (sessionId: string, level: ThinkingLevel) => void
  activateSession: (session: ChatSession) => void
  resetForNewSession: () => void
}

export const useSessionStore = create<SessionStore>((set, get) => ({
  sessions: [],
  activeSession: null,
  contextWindowState: null,
  isStreaming: false,
  availableModels: [],

  setSessions: (sessions) =>
    set((s) => ({
      sessions,
      activeSession: s.activeSession
        ? sessions.find((x) => x.id === s.activeSession!.id) ?? s.activeSession
        : null,
    })),

  setActiveSession: (session) => set({ activeSession: session }),
  setContextWindowState: (state) => set({ contextWindowState: state }),
  setStreaming: (v) => set({ isStreaming: v }),
  setAvailableModels: (models) => set({ availableModels: models }),

  updateSession: (id, updates) =>
    set((s) => ({
      sessions: s.sessions.map((sess) =>
        sess.id === id ? { ...sess, ...updates } : sess
      ),
      activeSession:
        s.activeSession?.id === id
          ? { ...s.activeSession, ...updates }
          : s.activeSession,
    })),

  addMessage: (sessionId, message) =>
    set((s) => ({
      sessions: s.sessions.map((sess) =>
        sess.id === sessionId
          ? { ...sess, messages: [...sess.messages, message] }
          : sess
      ),
      activeSession:
        s.activeSession?.id === sessionId
          ? {
              ...s.activeSession,
              messages: [...s.activeSession.messages, message],
            }
          : s.activeSession,
    })),

  switchModel: (sessionId, model, thinkingLevel) => {
    const updates: Partial<ChatSession> = { model }
    if (thinkingLevel !== undefined) updates.thinkingLevel = thinkingLevel
    get().updateSession(sessionId, updates)
  },

  switchThinkingLevel: (sessionId, level) => {
    get().updateSession(sessionId, { thinkingLevel: level })
  },

  activateSession: (session) => {
    set({
      activeSession: session,
      contextWindowState: null,
      isStreaming: false,
    })
    void window.agentAPI.getContextState(session.id).then((res) => {
      if (res.success && res.data) {
        set({ contextWindowState: res.data })
      }
    }).catch(console.error)
  },

  resetForNewSession: () => {
    set({
      contextWindowState: null,
      isStreaming: false,
    })
  },
}))

export type { ContextWindowState }
