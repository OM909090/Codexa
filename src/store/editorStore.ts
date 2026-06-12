import { create } from 'zustand'

interface OpenFile {
  path: string
  name: string
  content: string
  language: string
  isDirty: boolean
}

interface EditorStore {
  openFiles: OpenFile[]
  activeFilePath: string | null
  cursorPosition: { line: number; column: number } | null

  openFile: (file: OpenFile) => void
  closeFile: (path: string) => void
  setActiveFile: (path: string | null) => void
  setFileDirty: (path: string, dirty: boolean) => void
  setCursorPosition: (pos: { line: number; column: number } | null) => void
  updateFileContent: (path: string, content: string) => void
  saveFile: (path: string) => void
}

export const useEditorStore = create<EditorStore>((set) => ({
  openFiles: [],
  activeFilePath: null,
  cursorPosition: null,

  openFile: (file) =>
    set((s) => {
      const exists = s.openFiles.some((f) => f.path === file.path)
      return {
        openFiles: exists ? s.openFiles : [...s.openFiles, file],
        activeFilePath: file.path,
      }
    }),

  closeFile: (path) =>
    set((s) => {
      const idx = s.openFiles.findIndex((f) => f.path === path)
      const next = s.openFiles.filter((f) => f.path !== path)
      let active = s.activeFilePath
      if (active === path) {
        if (next.length === 0) {
          active = null
        } else {
          const nextIdx = Math.min(idx, next.length - 1)
          active = next[nextIdx].path
        }
      }
      return { openFiles: next, activeFilePath: active }
    }),

  setActiveFile: (path) => set({ activeFilePath: path }),

  setFileDirty: (path, dirty) =>
    set((s) => ({
      openFiles: s.openFiles.map((f) =>
        f.path === path ? { ...f, isDirty: dirty } : f
      ),
    })),

  setCursorPosition: (pos) => set({ cursorPosition: pos }),

  updateFileContent: (path, content) =>
    set((s) => ({
      openFiles: s.openFiles.map((f) =>
        f.path === path ? { ...f, content, isDirty: true } : f
      ),
    })),

  saveFile: (path) =>
    set((s) => ({
      openFiles: s.openFiles.map((f) =>
        f.path === path ? { ...f, isDirty: false } : f
      ),
    })),
}))
