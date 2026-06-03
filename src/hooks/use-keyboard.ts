import { useEffect, useCallback } from 'react'
import { useEditorStore } from '@/stores/use-editor-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { useTerminalStore } from '@/stores/use-terminal-store'
import { useSettingsStore } from '@/stores/use-settings-store'

export function useKeyboardShortcuts() {
  const activeTabId = useEditorStore((s) => s.activeTabId)
  const closeTab = useEditorStore((s) => s.closeTab)

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey
    if (!mod) return

    const key = e.key.toLowerCase()
    const shift = e.shiftKey

    // Ctrl/Cmd + O -> Open folder dialog
    if (key === 'o') {
      e.preventDefault()
      handleOpenFolder()
      return
    }

    // Ctrl/Cmd + , -> Open settings modal
    if (key === ',') {
      e.preventDefault()
      window.dispatchEvent(new CustomEvent('open-settings'))
      return
    }

    // Ctrl/Cmd + ` -> Toggle terminal in right panel
    if (key === '`') {
      e.preventDefault()
      useSettingsStore.getState().toggleRightPanelView('terminal')
      return
    }

    // Ctrl/Cmd + B -> Toggle file tree in right panel
    if (key === 'b') {
      e.preventDefault()
      useSettingsStore.getState().toggleRightPanelView('filetree')
      return
    }

    // Ctrl/Cmd + J -> Toggle editor in right panel
    if (key === 'j') {
      e.preventDefault()
      useSettingsStore.getState().toggleRightPanelView('editor')
      return
    }

    // Ctrl/Cmd + P -> Open file search
    if (key === 'p' && !shift) {
      e.preventDefault()
      window.dispatchEvent(new CustomEvent('toggle-search-panel'))
      return
    }

    // Ctrl/Cmd + W -> Close active tab
    if (key === 'w') {
      e.preventDefault()
      if (activeTabId) {
        const tabs = useEditorStore.getState().tabs
        const tab = tabs.find((t) => t.id === activeTabId)
        if (tab?.isDirty) {
          const confirmed = window.confirm(`"${tab.name}" has unsaved changes. Close anyway?`)
          if (!confirmed) return
        }
        closeTab(activeTabId)
      }
      return
    }

    // Ctrl/Cmd + S -> Save active file
    if (key === 's') {
      e.preventDefault()
      useEditorStore.getState().saveActiveFile().catch((err) => {
        console.error('Failed to save file:', err)
      })
      return
    }

    // Ctrl/Cmd + N -> New file (stub)
    if (key === 'n') {
      e.preventDefault()
      console.log('[Keyboard] New file (stub)')
      return
    }
  }, [activeTabId, closeTab])

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleKeyDown])
}

import { open } from '@tauri-apps/plugin-dialog'

export async function handleOpenFolder() {
  try {
    const selected = await open({ directory: true })
    if (selected && typeof selected === 'string') {
      useFileTreeStore.getState().loadDirectory(selected)
      useTerminalStore.getState().setProjectPath(selected)
      // Set project root for sandboxing
      import('@tauri-apps/api/core').then(({ invoke }) => {
        invoke('set_project_root', { path: selected }).catch(() => {})
      })
    }
  } catch {
    const path = prompt('Enter project path:')
    if (path) {
      useFileTreeStore.getState().loadDirectory(path)
      useTerminalStore.getState().setProjectPath(path)
      import('@tauri-apps/api/core').then(({ invoke }) => {
        invoke('set_project_root', { path }).catch(() => {})
      })
    }
  }
}
