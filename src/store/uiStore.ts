import { create } from 'zustand'
import type { ChatMode } from '../../types/chat'

export interface BrowserAction {
  id: string
  type:
    | 'navigate'
    | 'click'
    | 'type'
    | 'wait'
    | 'screenshot'
    | 'scroll'
    | 'read_file'
    | 'write_file'
    | 'run_command'
    | 'search_codebase'
    | 'fetch_url'
    | 'list_directory'
    | 'spawn_subagent'
  description: string
  command?: string
  thought?: string
  status: 'pending' | 'running' | 'success' | 'error'
  timestamp: number
  screenshotBase64?: string
  url?: string
  duration?: number
}

export type WorkspaceView = 'chat' | 'editor' | 'browser' | 'desktop'

interface UIStore {
  // ─── Layout ────────────────────────────────────────────────────────────────
  isTerminalOpen: boolean
  isChatMaximized: boolean
  isSettingsOpen: boolean
  projectName: string | null
  projectRoot: string | null
  chatMode: ChatMode
  workspaceView: WorkspaceView

  // ─── Browser ───────────────────────────────────────────────────────────────
  isBrowserMode: boolean
  browserUrl: string
  browserTitle: string
  browserCanGoBack: boolean
  browserCanGoForward: boolean
  browserIsLoading: boolean
  browserActions: BrowserAction[]
  browserScreenshot: string | null
  isBrowserRunning: boolean
  browserThought: string | undefined
  browserAction: string | undefined
  browserCommand: string | undefined

  // ─── Desktop ───────────────────────────────────────────────────────────────
  isDesktopMode: boolean
  desktopAction: string | undefined
  desktopThought: string | undefined
  isDesktopRunning: boolean
  desktopSourceId: string | null

  // ─── Actions ───────────────────────────────────────────────────────────────
  toggleTerminal: () => void
  toggleChatMaximized: () => void
  setSettingsOpen: (v: boolean) => void
  setChatMode: (mode: ChatMode) => void
  setProject: (name: string, root: string) => void
  setWorkspaceView: (view: WorkspaceView) => void

  // Browser actions
  setBrowserMode: (v: boolean) => void
  setBrowserUrl: (url: string) => void
  setBrowserTitle: (title: string) => void
  setBrowserNavState: (canBack: boolean, canForward: boolean) => void
  setBrowserLoading: (loading: boolean) => void
  addBrowserAction: (action: BrowserAction) => void
  updateBrowserActionStatus: (id: string, status: BrowserAction['status'], duration?: number) => void
  updateBrowserState: (screenshot: string, thought?: string, action?: string, command?: string) => void
  stopBrowserAgent: () => void
  closeBrowser: () => void
  clearBrowserActions: () => void

  // Desktop actions
  setDesktopMode: (v: boolean) => void
  setDesktopState: (action?: string, thought?: string, running?: boolean) => void
  setDesktopSourceId: (id: string | null) => void
  pauseDesktop: () => void
  stopDesktop: () => void
}

export const useUIStore = create<UIStore>((set) => ({
  // ─── Initial State ─────────────────────────────────────────────────────────
  isTerminalOpen: false,
  isChatMaximized: false,
  isSettingsOpen: false,
  projectName: null,
  projectRoot: null,
  chatMode: 'agent',
  workspaceView: 'editor',

  isBrowserMode: false,
  browserUrl: 'about:blank',
  browserTitle: '',
  browserCanGoBack: false,
  browserCanGoForward: false,
  browserIsLoading: false,
  browserActions: [],
  browserScreenshot: null,
  isBrowserRunning: false,
  browserThought: undefined,
  browserAction: undefined,
  browserCommand: undefined,

  isDesktopMode: false,
  desktopAction: undefined,
  desktopThought: undefined,
  isDesktopRunning: false,
  desktopSourceId: null,

  // ─── Layout Actions ────────────────────────────────────────────────────────
  toggleTerminal: () => set((s) => ({ isTerminalOpen: !s.isTerminalOpen })),
  toggleChatMaximized: () => set((s) => ({ isChatMaximized: !s.isChatMaximized })),
  setSettingsOpen: (v) => set({ isSettingsOpen: v }),
  setChatMode: (chatMode) => set({ chatMode }),
  setProject: (name, root) => set({ projectName: name, projectRoot: root }),
  setWorkspaceView: (view) =>
    set({
      workspaceView: view,
      isBrowserMode: view === 'browser',
      isDesktopMode: view === 'desktop',
    }),

  // ─── Browser Actions ──────────────────────────────────────────────────────
  setBrowserMode: (v) =>
    set({
      isBrowserMode: v,
      isDesktopMode: false,
      workspaceView: v ? 'browser' : 'editor',
    }),

  setBrowserUrl: (url) => set({ browserUrl: url }),
  setBrowserTitle: (title) => set({ browserTitle: title }),
  setBrowserNavState: (canBack, canForward) =>
    set({ browserCanGoBack: canBack, browserCanGoForward: canForward }),
  setBrowserLoading: (loading) => set({ browserIsLoading: loading }),

  addBrowserAction: (action) =>
    set((s) => ({
      browserActions: [...s.browserActions, action],
      isBrowserRunning: true,
    })),

  updateBrowserActionStatus: (id, status, duration) =>
    set((s) => ({
      browserActions: s.browserActions.map((a) =>
        a.id === id ? { ...a, status, duration: duration ?? a.duration } : a,
      ),
    })),

  updateBrowserState: (screenshot, thought, action, command) =>
    set((s) => ({
      browserScreenshot: screenshot,
      browserThought: thought ?? s.browserThought,
      browserAction: action ?? s.browserAction,
      browserCommand: command ?? s.browserCommand,
    })),

  // Stop agent but keep browser view open
  stopBrowserAgent: () =>
    set({
      isBrowserRunning: false,
      browserThought: undefined,
      browserAction: undefined,
      browserCommand: undefined,
    }),

  // Close the entire browser view
  closeBrowser: () =>
    set({
      isBrowserMode: false,
      isBrowserRunning: false,
      browserThought: undefined,
      browserAction: undefined,
      browserCommand: undefined,
      workspaceView: 'editor',
    }),

  clearBrowserActions: () => set({ browserActions: [] }),

  // ─── Desktop Actions ──────────────────────────────────────────────────────
  setDesktopMode: (v) =>
    set({
      isDesktopMode: v,
      isBrowserMode: false,
      workspaceView: v ? 'desktop' : 'editor',
    }),

  setDesktopState: (action, thought, running) =>
    set((s) => ({
      desktopAction: action ?? s.desktopAction,
      desktopThought: thought ?? s.desktopThought,
      isDesktopRunning: running ?? s.isDesktopRunning,
    })),

  setDesktopSourceId: (id) => set({ desktopSourceId: id }),

  pauseDesktop: () => set((s) => ({ isDesktopRunning: !s.isDesktopRunning })),

  stopDesktop: () =>
    set({
      isDesktopRunning: false,
      isDesktopMode: false,
      desktopAction: undefined,
      desktopThought: undefined,
      workspaceView: 'editor',
    }),
}))
