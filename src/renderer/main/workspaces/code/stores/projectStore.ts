import { create } from 'zustand'
import type { FileNode } from '@shared/ipc'

interface ProjectState {
  root: string | null
  name: string | null
  tree: FileNode[]
  expandedDirs: Set<string>
  selectedFile: string | null
  setProject: (root: string, name: string, tree: FileNode[]) => void
  setTree: (tree: FileNode[]) => void
  toggleDir: (path: string) => void
  selectFile: (path: string) => void
  closeProject: () => void
}

export const useProjectStore = create<ProjectState>((set) => ({
  root: null,
  name: null,
  tree: [],
  expandedDirs: new Set(),
  selectedFile: null,

  setProject: (root, name, tree) => set({ root, name, tree, expandedDirs: new Set([root]) }),

  setTree: (tree) => set({ tree }),

  toggleDir: (path) => set((s) => {
    const next = new Set(s.expandedDirs)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    return { expandedDirs: next }
  }),

  selectFile: (path) => set({ selectedFile: path }),

  closeProject: () => set({ root: null, name: null, tree: [], expandedDirs: new Set(), selectedFile: null })
}))
