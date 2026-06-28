import { create } from 'zustand'

export interface OpenFile {
  path: string
  name: string
  content: string
  language: string
  isDirty: boolean
  cursorLine?: number
  cursorCol?: number
}

interface EditorState {
  openFiles: OpenFile[]
  activeFilePath: string | null
  pinnedTabs: string[]
  cursor: { line: number; col: number } | null
  openFile: (file: OpenFile) => void
  closeFile: (path: string) => void
  setActiveFile: (path: string) => void
  updateContent: (path: string, content: string) => void
  markSaved: (path: string) => void
  pinTab: (path: string) => void
  unpinTab: (path: string) => void
  setCursor: (line: number, col: number) => void
  reloadFile: (path: string, content: string) => void
  getActive: () => OpenFile | null
}

export const useEditorStore = create<EditorState>((set, get) => ({
  openFiles: [],
  activeFilePath: null,
  pinnedTabs: [],
  cursor: null,

  openFile: (file) => set((s) => {
    const exists = s.openFiles.find((f) => f.path === file.path)
    if (exists) return { activeFilePath: file.path }
    return { openFiles: [...s.openFiles, file], activeFilePath: file.path }
  }),

  closeFile: (path) => set((s) => {
    if (s.pinnedTabs.includes(path)) return s
    const remaining = s.openFiles.filter((f) => f.path !== path)
    const newActive = s.activeFilePath === path
      ? remaining[remaining.length - 1]?.path ?? null
      : s.activeFilePath
    return { openFiles: remaining, activeFilePath: newActive }
  }),

  setActiveFile: (path) => set({ activeFilePath: path }),

  updateContent: (path, content) => set((s) => ({
    openFiles: s.openFiles.map((f) => f.path === path ? { ...f, content, isDirty: true } : f)
  })),

  markSaved: (path) => set((s) => ({
    openFiles: s.openFiles.map((f) => f.path === path ? { ...f, isDirty: false } : f)
  })),

  pinTab: (path) => set((s) => s.pinnedTabs.includes(path) ? s : { pinnedTabs: [...s.pinnedTabs, path] }),
  unpinTab: (path) => set((s) => ({ pinnedTabs: s.pinnedTabs.filter((p) => p !== path) })),

  setCursor: (line, col) => set({ cursor: { line, col } }),

  reloadFile: (path, content) => set((s) => ({
    openFiles: s.openFiles.map((f) => f.path === path ? { ...f, content, isDirty: false } : f)
  })),

  getActive: () => {
    const { openFiles, activeFilePath } = get()
    return openFiles.find((f) => f.path === activeFilePath) ?? null
  }
}))
