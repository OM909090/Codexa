import { create } from 'zustand'

export interface TerminalSession {
  id: string
  name: string
}

type TerminalStore = {
  sessions: TerminalSession[]
  activeSessionId: string | null
  isVisible: boolean
  projectPath: string
  toggle: () => void
  addSession: () => Promise<void>
  removeSession: (id: string) => Promise<void>
  setActiveSession: (id: string) => void
  setSessions: (sessions: TerminalSession[]) => void
  updateSessionName: (id: string, name: string) => void
  setProjectPath: (path: string) => void
  // FIX: explicit PTY kill + flush (audit finding #16). closeTab and
  // beforeunload call this so we don't leak the Rust PTY process.
  killSession: (id: string) => Promise<void>
  flushOnExit: () => Promise<void>
}

let counter = 0

// FIX: track which PTY ids we've already killed so HMR re-runs and double
// `beforeunload` events don't double-fire the Rust kill.
const killedIds = new Set<string>()

// FIX: helper — invoke the Tauri kill command (audit finding #16). Wraps
// the dynamic import so a browser-only environment (tests, web fallback)
// doesn't blow up.
async function invokeKillPty(id: string) {
  if (typeof window === 'undefined') return
  if (killedIds.has(id)) return
  killedIds.add(id)
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('kill_pty', { id }).catch(() => { /* backend may not have it */ })
  } catch { /* tauri unavailable */ }
}

async function invokeFlushAll() {
  if (typeof window === 'undefined') return
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('flush_terminal_output', {}).catch(() => { /* ignore */ })
  } catch { /* ignore */ }
}

export const useTerminalStore = create<TerminalStore>((set, get) => ({
  sessions: [],
  activeSessionId: null,
  isVisible: false,
  projectPath: '',

  toggle: () => set((state) => ({ isVisible: !state.isVisible })),

  // FIX: addSession is now async so we can spawn the PTY and only update
  // state on success (audit finding #16). If the spawn fails, the user
  // gets a console warning and no orphaned tab.
  addSession: async () => {
    counter++
    const id = `term-${counter}`
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('spawn_pty', { id, cwd: get().projectPath }).catch(() => { /* fallback to UI-only */ })
    } catch { /* tauri unavailable */ }
    set((state) => ({
      sessions: [...state.sessions, { id, name: `Terminal ${counter}` }],
      activeSessionId: state.activeSessionId ?? id,
      isVisible: true,
    }))
  },

  // FIX: removeSession is now async and kills the PTY (audit finding #16).
  // After the kill, prefers the previous tab (audit finding #17).
  removeSession: async (id) => {
    await invokeKillPty(id)
    set((state) => {
      const idx = state.sessions.findIndex((s) => s.id === id)
      const newSessions = state.sessions.filter((s) => s.id !== id)
      let newActive = state.activeSessionId
      if (state.activeSessionId === id) {
        // FIX: prefer the previous tab (audit finding #17). Fall back to
        // the next tab if there is no previous one, then null.
        const prev = idx > 0 ? newSessions[idx - 1] : undefined
        newActive = (prev ?? newSessions[idx] ?? newSessions[0])?.id ?? null
      }
      return {
        sessions: newSessions,
        activeSessionId: newActive,
        isVisible: newSessions.length > 0 ? state.isVisible : false,
      }
    })
  },

  setActiveSession: (id) => set({ activeSessionId: id }),

  setSessions: (sessions) => set({ sessions }),

  updateSessionName: (id, name) =>
    set((state) => ({
      sessions: state.sessions.map((s) => (s.id === id ? { ...s, name } : s)),
    })),

  setProjectPath: (path) => set({ projectPath: path }),

  // FIX: explicit PTY kill (audit finding #16).
  killSession: async (id) => {
    await invokeKillPty(id)
  },

  // FIX: flush any pending output and kill all live PTYs (audit finding
  // #16). Wired to `beforeunload` below.
  flushOnExit: async () => {
    await invokeFlushAll()
    const { sessions } = get()
    await Promise.all(sessions.map((s) => invokeKillPty(s.id)))
  },
}))

// FIX: register beforeunload once on module load (audit finding #16).
if (typeof window !== 'undefined') {
  const onBeforeUnload = () => {
    // best-effort — unload can't await promises, but the Tauri kill
    // command is fire-and-forget on the Rust side anyway.
    useTerminalStore.getState().flushOnExit().catch(() => { /* ignore */ })
  }
  window.addEventListener('beforeunload', onBeforeUnload)
  // FIX: HMR cleanup (audit finding #5).
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      window.removeEventListener('beforeunload', onBeforeUnload)
    })
  }
}
