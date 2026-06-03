import { create } from 'zustand'

export type AppPhase = 'loading' | 'welcome' | 'editor'

type AppStore = {
  phase: AppPhase
  setPhase: (phase: AppPhase) => void
}

export const useAppStore = create<AppStore>((set) => ({
  phase: 'loading',
  setPhase: (phase) => set({ phase }),
}))
