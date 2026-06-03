import { create } from 'zustand'

const STORAGE_KEY = 'antigravity-theme'

type ThemeStore = {
  theme: 'system' | 'light' | 'dark'
  resolved: 'light' | 'dark'
  setTheme: (theme: 'system' | 'light' | 'dark') => void
}

function getSystemTheme(): 'light' | 'dark' {
  if (typeof window === 'undefined' || !window.matchMedia) return 'dark'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function applyTheme(resolved: 'light' | 'dark') {
  if (typeof document === 'undefined') return
  document.documentElement.classList.remove('light', 'dark')
  document.documentElement.classList.add(resolved)
}

function loadPersistedTheme(): 'system' | 'light' | 'dark' | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw === 'system' || raw === 'light' || raw === 'dark') return raw
  } catch {
    /* ignore */
  }
  return null
}

function persistTheme(theme: 'system' | 'light' | 'dark') {
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    /* ignore */
  }
}

function createInitialState() {
  const persisted = loadPersistedTheme()
  const theme = persisted ?? 'system'
  const resolved = theme === 'system' ? getSystemTheme() : theme
  applyTheme(resolved)
  return { theme, resolved }
}

export const useThemeStore = create<ThemeStore>((set) => {
  const state = createInitialState()

  if (typeof window !== 'undefined' && window.matchMedia) {
    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => {
      const current = useThemeStore.getState()
      if (current.theme === 'system') {
        const resolved = getSystemTheme()
        applyTheme(resolved)
        set({ resolved })
      }
    }
    mql.addEventListener('change', handler)
  }

  return {
    ...state,

    setTheme: (theme) => {
      const resolved = theme === 'system' ? getSystemTheme() : theme
      applyTheme(resolved)
      persistTheme(theme)
      set({ theme, resolved })
    },
  }
})
