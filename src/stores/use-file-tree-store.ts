import { create } from 'zustand'
import { invoke } from '@tauri-apps/api/core'

export interface FileEntry {
  id: string
  name: string
  path: string
  type: 'file' | 'directory'
  children?: FileEntry[]
}

interface LoadError {
  message: string
  code?: string
}

type FileTreeStore = {
  rootPath: string
  rootEntries: FileEntry[]
  selectedFile: string | null
  loadError: LoadError | null
  setRootPath: (path: string) => void
  setRootEntries: (entries: FileEntry[]) => void
  selectFile: (path: string | null) => void
  loadDirectory: (path: string) => Promise<void>
  refresh: () => Promise<void>
  createFile: (path: string) => Promise<void>
  createDirectory: (path: string) => Promise<void>
  renameFile: (oldPath: string, newPath: string) => Promise<void>
  deleteFile: (path: string) => Promise<void>
}

function parseFileTree(basePath: string, rawEntries: { name: string; type: string; path: string; children?: unknown[] }[]): FileEntry[] {
  return rawEntries.map((entry) => ({
    id: entry.path,
    name: entry.name,
    path: entry.path,
    type: entry.type as 'file' | 'directory',
    children: entry.children
      ? parseFileTree(basePath, entry.children as { name: string; type: string; path: string; children?: unknown[] }[])
      : undefined,
  }))
}

export const useFileTreeStore = create<FileTreeStore>((set, get) => ({
  rootPath: '',
  rootEntries: [],
  selectedFile: null,
  loadError: null,

  setRootPath: (path) => set({ rootPath: path }),

  setRootEntries: (entries) => set({ rootEntries: entries }),

  selectFile: (path) => set({ selectedFile: path }),

  loadDirectory: async (path: string) => {
    set({ selectedFile: null, loadError: null })
    // FIX: load-directory-mutex: if a previous loadDirectory is in flight,
    // skip the new one instead of racing. The keyboard shortcut and the
    // folder-picker can both fire handleOpenFolder back-to-back; the
    // second one would otherwise cancel the first mid-read.
    const self = useFileTreeStore.getState().loadDirectory as unknown as { __inflight?: Promise<void> }
    if (self.__inflight) return self.__inflight
    const promise = (async () => {
      try {
        // Set project root FIRST so read_dir and all tools work immediately
        await invoke('set_project_root', { path }).catch((e) => {
          console.warn('Failed to set project root in Tauri backend:', e instanceof Error ? e.message : String(e))
        })
        const entries = await invoke<{ name: string; type: string; path: string; children?: unknown[] }[]>('read_dir', { path })
        const tree = parseFileTree(path, entries)
        set({ rootEntries: tree, rootPath: path })
        // Auto-switch sidebar to explorer mode so user sees the file tree
        const { useConversationStore } = await import('@/stores/use-conversation-store')
        useConversationStore.getState().setSidebarMode('explorer')
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        set({ rootEntries: [], rootPath: path, loadError: { message } })
      } finally {
        self.__inflight = undefined
      }
    })()
    self.__inflight = promise
    return promise
  },

  refresh: async () => {
    const { rootPath, loadDirectory } = get()
    if (rootPath) {
      await loadDirectory(rootPath)
    }
  },

  createFile: async (path: string) => {
    try {
      await invoke('create_file', { path })
      await get().refresh()
    } catch (err) {
      console.error('Failed to create file:', err)
      throw err
    }
  },

  createDirectory: async (path: string) => {
    try {
      await invoke('create_directory', { path })
      await get().refresh()
    } catch (err) {
      console.error('Failed to create directory:', err)
      throw err
    }
  },

  renameFile: async (oldPath: string, newPath: string) => {
    try {
      await invoke('rename_file', { old_path: oldPath, new_path: newPath })
      await get().refresh()
    } catch (err) {
      console.error('Failed to rename file:', err)
      throw err
    }
  },

  deleteFile: async (path: string) => {
    try {
      await invoke('delete_file_or_dir', { path })
      await get().refresh()
    } catch (err) {
      console.error('Failed to delete file:', err)
      throw err
    }
  },
}))
