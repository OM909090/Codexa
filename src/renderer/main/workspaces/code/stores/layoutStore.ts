import { create } from 'zustand'

export type PanelId = 'files' | 'editor' | 'agent' | 'inspector' | 'pipeline'
export type Position = 'left' | 'center' | 'right'

export type Arrangement = {
  id: string
  name: string
  description: string
  positions: Record<Position, PanelId>
}

export const ARRANGEMENTS: Record<string, Arrangement> = {
  sidekick: {
    id: 'sidekick',
    name: 'Sidekick',
    description: 'Files left, editor center, agent right',
    positions: { left: 'files', center: 'editor', right: 'agent' }
  },
  commander: {
    id: 'commander',
    name: 'Commander',
    description: 'Agent left, editor center, files right',
    positions: { left: 'agent', center: 'editor', right: 'files' }
  },
  focus: {
    id: 'focus',
    name: 'Focus',
    description: 'Files left, agent center, editor right',
    positions: { left: 'files', center: 'agent', right: 'editor' }
  },
  'reverse-focus': {
    id: 'reverse-focus',
    name: 'Reverse Focus',
    description: 'Editor left, agent center, files right',
    positions: { left: 'editor', center: 'agent', right: 'files' }
  },
  'editor-first': {
    id: 'editor-first',
    name: 'Editor First',
    description: 'Editor left, files center, agent right',
    positions: { left: 'editor', center: 'files', right: 'agent' }
  },
  'agent-sandwich': {
    id: 'agent-sandwich',
    name: 'Agent Sandwich',
    description: 'Agent left, files center, editor right',
    positions: { left: 'agent', center: 'files', right: 'editor' }
  },
  preview: {
    id: 'preview',
    name: 'Preview',
    description: 'Files left, editor center, inspector right',
    positions: { left: 'files', center: 'editor', right: 'inspector' }
  },
  pipelines: {
    id: 'pipelines',
    name: 'Pipelines',
    description: 'Files left, pipeline center, editor right',
    positions: { left: 'files', center: 'pipeline', right: 'editor' }
  }
}

interface LayoutState {
  arrangementId: string
  panelSizes: { files: number; agent: number; terminal: number; inspector: number; pipeline: number }
  collapsed: { files: boolean; agent: boolean; terminal: boolean; inspector: boolean; pipeline: boolean }
  focusMode: boolean
  showPicker: boolean
  setArrangement: (id: string) => void
  togglePanel: (panel: keyof LayoutState['collapsed']) => void
  setPanelSize: (panel: keyof LayoutState['panelSizes'], size: number) => void
  toggleFocusMode: () => void
  togglePicker: () => void
  setPicker: (show: boolean) => void
}

export const useLayoutStore = create<LayoutState>((set) => ({
  arrangementId: 'sidekick',
  panelSizes: { files: 220, agent: 380, terminal: 180, inspector: 360, pipeline: 360 },
  collapsed: { files: false, agent: false, terminal: false, inspector: false, pipeline: false },
  focusMode: false,
  showPicker: false,
  setArrangement: (id) => set({ arrangementId: id, showPicker: false }),
  togglePanel: (panel) => set((s) => ({ collapsed: { ...s.collapsed, [panel]: !s.collapsed[panel] } })),
  setPanelSize: (panel, size) => set((s) => ({ panelSizes: { ...s.panelSizes, [panel]: size } })),
  toggleFocusMode: () => set((s) => ({ focusMode: !s.focusMode })),
  togglePicker: () => set((s) => ({ showPicker: !s.showPicker })),
  setPicker: (show) => set({ showPicker: show })
}))
