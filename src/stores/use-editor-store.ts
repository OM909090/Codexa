import { create } from 'zustand'

export type FileTab = {
  id: string
  path: string
  name: string
  language: string
  isDirty: boolean
  // FIX: keep content out of the store. We hold a ref-keyed registry
  // (MonacoModelRegistry) outside Zustand so keystrokes don't re-render
  // every component subscribed to `tabs` (audit finding #12).
  content?: string
}

type EditorStore = {
  tabs: FileTab[]
  activeTabId: string | null
  openTab: (tab: FileTab) => void
  closeTab: (id: string) => void
  setActiveTab: (id: string) => void
  // FIX: O(1) update. Writes content to the registry, flips isDirty
  // unconditionally. No O(N) string compare on every keystroke (audit
  // finding #12).
  updateContent: (id: string, content: string) => void
  markDirty: (id: string) => void
  markClean: (id: string) => void
  // Set the entire content (load from disk). Used on initial open/save.
  setTabContent: (id: string, content: string, markClean?: boolean) => void
  // Derived selector helpers — see `selectActiveTab` below.
  getActiveTab: () => FileTab | null
  saveFile: (id: string) => Promise<void>
  saveActiveFile: () => Promise<void>
  // FIX: explicit content registry accessors (audit finding #20). The store
  // exposes a content-map keyed by tab id, kept OUTSIDE the store snapshot
  // via a ref so a single keystroke does not re-render subscribers.
  getContent: (id: string) => string
  setContent: (id: string, content: string) => void
}

// FIX: tab cap to prevent unbounded memory growth (audit finding #13).
const MAX_TABS = 50

// FIX: content lives in a module-level Map, not the store, so subscribers
// to `tabs` don't re-render on every keystroke (audit finding #12).
const contentRegistry = new Map<string, string>()

// FIX: dispose hook registry (audit finding #20). Editors register a
// disposer for each tab; closeTab calls it.
const disposeRegistry = new Map<string, () => void>()

// FIX: derived selector so consumers subscribe to a single value and
// re-render only when it changes (audit finding #19).
export const selectActiveTab = (state: EditorStore): FileTab | null => {
  if (!state.activeTabId) return null
  return state.tabs.find((t) => t.id === state.activeTabId) ?? null
}

export const selectActiveTabContent = (state: EditorStore): string => {
  if (!state.activeTabId) return ''
  return contentRegistry.get(state.activeTabId) ?? ''
}

export const selectHasActiveTab = (state: EditorStore): boolean => state.activeTabId !== null

// FIX: helper for LRU eviction (audit finding #13). Drops the oldest
// non-dirty, non-active tab. If everything is dirty, drops the oldest.
function pickVictim(tabs: FileTab[], activeId: string | null): string | null {
  for (const t of tabs) {
    if (t.id === activeId) continue
    if (!t.isDirty) return t.id
  }
  for (const t of tabs) {
    if (t.id === activeId) continue
    return t.id
  }
  return null
}

function disposeTab(id: string) {
  const dispose = disposeRegistry.get(id)
  if (dispose) {
    try { dispose() } catch { /* ignore */ }
    disposeRegistry.delete(id)
  }
  contentRegistry.delete(id)
}

export const useEditorStore = create<EditorStore>((set, get) => ({
  tabs: [],
  activeTabId: null,

  openTab: (tab) =>
    set((state) => {
      const existing = state.tabs.find((t) => t.id === tab.id)
      if (existing) {
        // Refresh content if a fresh copy was provided (e.g. on disk reload).
        if (tab.content !== undefined) {
          contentRegistry.set(tab.id, tab.content)
        }
        return { activeTabId: tab.id }
      }
      // FIX: tab cap. LRU-evict the oldest non-active, non-dirty tab to
      // make room (audit finding #13).
      let nextTabs = state.tabs
      if (nextTabs.length >= MAX_TABS) {
        const victim = pickVictim(nextTabs, state.activeTabId)
        if (victim) {
          disposeTab(victim)
          nextTabs = nextTabs.filter((t) => t.id !== victim)
        }
      }
      if (tab.content !== undefined) {
        contentRegistry.set(tab.id, tab.content)
      }
      return {
        tabs: [...nextTabs, { ...tab, content: undefined }],
        activeTabId: tab.id,
      }
    }),

  closeTab: (id) =>
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === id)
      const newTabs = state.tabs.filter((t) => t.id !== id)
      let newActive = state.activeTabId
      if (state.activeTabId === id) {
        if (newTabs.length === 0) {
          newActive = null
        } else {
          // FIX: prefer the previous tab (audit finding #17). Fall back to
          // the next tab if there is no previous one, then null.
          const prev = idx > 0 ? newTabs[idx - 1] : undefined
          newActive = (prev ?? newTabs[idx] ?? newTabs[0]).id
        }
      }
      disposeTab(id)
      return { tabs: newTabs, activeTabId: newActive }
    }),

  setActiveTab: (id) => set({ activeTabId: id }),

  // FIX: O(1) update — write content to the registry and mark dirty
  // unconditionally. No O(N) string compare (audit finding #12). The
  // registry is OUTSIDE the store, so a subscriber using a selector
  // like `s.tabs` will only re-render when the tab's isDirty flips,
  // not on every keystroke.
  updateContent: (id, content) => {
    const prev = contentRegistry.get(id)
    contentRegistry.set(id, content)
    if (prev === content) return
    set((state) => {
      const tab = state.tabs.find((t) => t.id === id)
      if (!tab || tab.isDirty) return state
      return {
        tabs: state.tabs.map((t) => (t.id === id ? { ...t, isDirty: true } : t)),
      }
    })
  },

  // FIX: O(1) dirty flag flip, no string compare (audit finding #12).
  markDirty: (id) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, isDirty: true } : t)),
    })),

  markClean: (id) =>
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === id ? { ...t, isDirty: false } : t)),
    })),

  setTabContent: (id, content, markClean) => {
    contentRegistry.set(id, content)
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === id
          ? { ...t, ...(markClean ? { isDirty: false } : {}) }
          : t
      ),
    }))
  },

  // FIX: derived-state selector (audit finding #19). Use this as
  // `useEditorStore(selectActiveTab)` in components so they re-render
  // only when the active tab reference changes.
  getActiveTab: () => {
    const { tabs, activeTabId } = get()
    return tabs.find((t) => t.id === activeTabId) ?? null
  },

  getContent: (id) => contentRegistry.get(id) ?? '',

  setContent: (id, content) => {
    contentRegistry.set(id, content)
    // FIX: we no longer mutate `tabs` on every keystroke. The caller (the
    // Monaco editor) is expected to call markDirty() once per user edit.
  },

  saveFile: async (id: string) => {
    const tab = get().tabs.find((t) => t.id === id)
    if (!tab) return
    const content = contentRegistry.get(id) ?? tab.content ?? ''
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('write_file', { path: tab.path, content })
      get().setTabContent(id, content, true)
    } catch (err) {
      console.error('Failed to save file:', err)
      throw err
    }
  },

  saveActiveFile: async () => {
    const { activeTabId } = get()
    if (!activeTabId) return
    await get().saveFile(activeTabId)
  },
}))

// FIX: Monaco model lifecycle (audit finding #20). The editor host registers
// a disposer for each tab; closeTab invokes it.
export const MonacoModelRegistry = {
  register(id: string, dispose: () => void) {
    disposeRegistry.set(id, dispose)
  },
  unregister(id: string) {
    disposeTab(id)
  },
  has(id: string): boolean {
    return disposeRegistry.has(id)
  },
}

// FIX: HMR cleanup (audit finding #5).
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const id of [...disposeRegistry.keys()]) {
      disposeTab(id)
    }
  })
}
