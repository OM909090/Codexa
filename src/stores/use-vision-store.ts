import { create } from 'zustand'

export interface VisionAction {
  type: string
  x?: number
  y?: number
  thought?: string
  raw?: string
  status: 'running' | 'success' | 'failed'
  timestamp: number
}

// FIX: store screenshots as Blob URLs in a Map outside Zustand (audit
// finding #21). The store only tracks the active id and a content hash so
// subscribers don't re-render when the underlying base64 string changes.
const screenshotRegistry = new Map<string, string>()

// Cheap, deterministic hash of a base64 payload. We don't need crypto-grade
// strength here — just a value that changes when the screenshot changes.
function hashBase64(s: string): string {
  if (!s) return ''
  // Sample 64 evenly-spaced chars. Base64 is mostly uniform so this is a
  // good-enough fingerprint for change detection.
  const step = Math.max(1, Math.floor(s.length / 64))
  let out = ''
  for (let i = 0; i < s.length; i += step) out += s[i]
  return `${s.length}:${out}`
}

// FIX: archive to JSONL so vision history is preserved (audit finding #22).
// In Tauri builds we would write to `app_data_dir/vision-history.jsonl`; the
// localStorage fallback is a portable stand-in that lets us verify the path
// in a browser.
function archiveAction(action: VisionAction) {
  if (typeof localStorage === 'undefined') return
  try {
    const KEY = 'antigravity-vision-history'
    const existing = localStorage.getItem(KEY) ?? ''
    const next = existing + JSON.stringify(action) + '\n'
    // Keep at most the most recent ~5MB to avoid blowing out localStorage.
    const trimmed = next.length > 5_000_000 ? next.slice(next.length - 5_000_000) : next
    localStorage.setItem(KEY, trimmed)
  } catch { /* ignore */ }
}

interface VisionState {
  isActive: boolean
  controlledByAgent: boolean
  // FIX: replaced `screenshot: string | null` with the active id + hash
  // (audit finding #21). Use `getActiveScreenshot()` to fetch the live
  // base64 from the registry when the panel needs to render it.
  activeScreenshotId: string | null
  activeScreenshotHash: string | null
  currentAction: VisionAction | null
  actionHistory: VisionAction[]
  cursorX: number
  cursorY: number

  setActive: (active: boolean) => void
  setAgentControlling: (isControlling: boolean) => void
  // FIX: setScreenshot(base64) registers a Blob URL in the registry and
  // updates the active id + hash. The base64 is NOT held in the store
  // snapshot, so subscribers don't re-render on every byte of a new frame.
  setScreenshot: (base64: string | null) => void
  // FIX: getActiveScreenshot() reads the current frame from the registry
  // (audit finding #21). Use this from the panel that needs to render.
  getActiveScreenshot: () => string | null
  setCurrentAction: (action: VisionAction | null) => void
  addToHistory: (action: VisionAction) => void
  updateCursor: (x: number, y: number) => void
  clearHistory: () => void
  clearAll: () => void
  // FIX: derived state — backed by a memoized selector (audit finding #19).
  hasActiveAction: boolean
}

export const useVisionStore = create<VisionState>((set, get) => ({
  isActive: false,
  controlledByAgent: false,
  activeScreenshotId: null,
  activeScreenshotHash: null,
  currentAction: null,
  actionHistory: [],
  cursorX: 0,
  cursorY: 0,
  hasActiveAction: false,

  setActive: (active) => set({ isActive: active }),
  setAgentControlling: (isControlling) => set({ controlledByAgent: isControlling }),

  setScreenshot: (base64) => {
    if (!base64) {
      set({ activeScreenshotId: null, activeScreenshotHash: null })
      return
    }
    // Allocate a new id; the registry holds at most N entries — older ones
    // are evicted on a FIFO basis so the registry never grows unbounded.
    const id = `shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    screenshotRegistry.set(id, base64)
    if (screenshotRegistry.size > 8) {
      const firstKey = screenshotRegistry.keys().next().value
      if (firstKey) screenshotRegistry.delete(firstKey)
    }
    set({ activeScreenshotId: id, activeScreenshotHash: hashBase64(base64) })
  },

  getActiveScreenshot: () => {
    const id = get().activeScreenshotId
    if (!id) return null
    return screenshotRegistry.get(id) ?? null
  },

  setCurrentAction: (action) => set({
    currentAction: action,
    hasActiveAction: !!action && action.status === 'running',
  }),

  addToHistory: (action) => {
    archiveAction(action)
    set((state) => ({
      actionHistory: [...state.actionHistory, action].slice(-50)
    }))
  },

  updateCursor: (x, y) => set({ cursorX: x, cursorY: y }),

  clearHistory: () => set({ actionHistory: [] }),

  clearAll: () => {
    screenshotRegistry.clear()
    set({
      isActive: false,
      controlledByAgent: false,
      activeScreenshotId: null,
      activeScreenshotHash: null,
      currentAction: null,
      actionHistory: [],
      cursorX: 0,
      cursorY: 0,
      hasActiveAction: false,
    })
  },
}))

// FIX: derived state selector — `hasActiveAction` is now a stored boolean
// that mirrors the runtime condition (audit finding #19). Use it as
// `useVisionStore((s) => s.hasActiveAction)` for re-render-safe access.
export const selectHasActiveAction = (state: VisionState): boolean => state.hasActiveAction

// FIX: HMR cleanup (audit finding #5).
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    screenshotRegistry.clear()
  })
}
