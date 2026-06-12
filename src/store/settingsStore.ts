import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'

export type Theme = 'dark' | 'light'

interface SettingsStore {
  theme: Theme
  fontSize: number
  fontFamily: string
  showLineNumbers: boolean
  showMinimap: boolean
  wordWrap: boolean
  autoSave: boolean
  confirmBeforeTerminal: boolean
  compactMode: boolean

  setTheme: (theme: Theme) => void
  setFontSize: (size: number) => void
  setFontFamily: (family: string) => void
  toggleLineNumbers: () => void
  toggleMinimap: () => void
  toggleWordWrap: () => void
  toggleAutoSave: () => void
  toggleConfirmTerminal: () => void
  toggleCompactMode: () => void
}

const safeStorage = {
  getItem: (name: string) => {
    try {
      return localStorage.getItem(name)
    } catch {
      return null
    }
  },
  setItem: (name: string, value: string) => {
    try {
      localStorage.setItem(name, value)
    } catch (e) {
      console.error('Failed to save setting:', e)
    }
  },
  removeItem: (name: string) => {
    try {
      localStorage.removeItem(name)
    } catch (e) {
      console.error('Failed to remove setting:', e)
    }
  },
}

export const useSettingsStore = create<SettingsStore>()(
  persist(
    (set) => ({
      theme: 'dark',
      fontSize: 13,
      fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      showLineNumbers: true,
      showMinimap: false,
      wordWrap: true,
      autoSave: false,
      confirmBeforeTerminal: false,
      compactMode: false,

      setTheme: (theme) => set({ theme }),
      setFontSize: (fontSize) => set({ fontSize: Math.max(8, Math.min(32, fontSize)) }),
      setFontFamily: (fontFamily) => set({ fontFamily }),
      toggleLineNumbers: () => set((s) => ({ showLineNumbers: !s.showLineNumbers })),
      toggleMinimap: () => set((s) => ({ showMinimap: !s.showMinimap })),
      toggleWordWrap: () => set((s) => ({ wordWrap: !s.wordWrap })),
      toggleAutoSave: () => set((s) => ({ autoSave: !s.autoSave })),
      toggleConfirmTerminal: () => set((s) => ({ confirmBeforeTerminal: !s.confirmBeforeTerminal })),
      toggleCompactMode: () => set((s) => ({ compactMode: !s.compactMode })),
    }),
    {
      name: 'antigravity-settings',
      storage: createJSONStorage(() => safeStorage),
    },
  ),
)
