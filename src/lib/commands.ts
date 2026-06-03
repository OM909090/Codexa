/**
 * Command Palette — Cmd+Shift+P quick command access
 *
 * AGENT.md Phase 1-4: Global command palette with file actions,
 * editor commands, agent controls, git operations, and view toggles.
 */

import { useAgentStore } from '@/stores/use-agent-store'
import { useEditorStore } from '@/stores/use-editor-store'
import { useFileTreeStore } from '@/stores/use-file-tree-store'
import { useSettingsStore } from '@/stores/use-settings-store'

const isMac = typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac')
const mod = isMac ? 'Cmd' : 'Ctrl'

export interface Command {
  id: string
  label: string
  description: string
  category: 'file' | 'edit' | 'view' | 'agent' | 'terminal' | 'git' | 'project'
  shortcut?: string
  action: () => void
}

export function getCommands(): Command[] {
  const editor = useEditorStore.getState()
  const files = useFileTreeStore.getState()
  const agent = useAgentStore.getState()
  const settings = useSettingsStore.getState()

  return [
    // Files
    { id: 'file:open-folder', label: 'Open Folder', description: 'Open a project folder', category: 'file', shortcut: `${mod}+O`, action: () => window.dispatchEvent(new CustomEvent('command:open-folder')) },
    { id: 'file:new-file', label: 'New File', description: 'Create a new file', category: 'file', shortcut: `${mod}+N`, action: () => window.dispatchEvent(new CustomEvent('command:new-file')) },
    { id: 'file:save', label: 'Save File', description: 'Save current file', category: 'file', shortcut: `${mod}+S`, action: () => editor.saveActiveFile() },
    { id: 'file:save-all', label: 'Save All', description: 'Save all open files', category: 'file', shortcut: `${mod}+Shift+S`, action: () => {
      for (const tab of editor.tabs) { editor.saveFile(tab.id) }
    }},
    { id: 'file:close-tab', label: 'Close Tab', description: 'Close current editor tab', category: 'file', shortcut: `${mod}+W`, action: () => {
      if (editor.activeTabId) editor.closeTab(editor.activeTabId)
    }},
    { id: 'file:quick-open', label: 'Quick Open File', description: 'Search and open a file', category: 'file', shortcut: `${mod}+P`, action: () => window.dispatchEvent(new CustomEvent('command:quick-open')) },
    { id: 'file:refresh-tree', label: 'Refresh File Tree', description: 'Refresh the file explorer', category: 'file', action: () => files.refresh() },

    // View
    { id: 'view:toggle-sidebar', label: 'Toggle Sidebar', description: 'Show/hide file tree', category: 'view', shortcut: `${mod}+B`, action: () => settings.setShowFileTree(!settings.showFileTree) },
    { id: 'view:toggle-agent', label: 'Toggle Agent Panel', description: 'Show/hide AI agent chat', category: 'view', shortcut: `${mod}+J`, action: () => settings.setShowAgentPanel(!settings.showAgentPanel) },
    { id: 'view:toggle-terminal', label: 'Toggle Terminal', description: 'Show/hide terminal', category: 'view', shortcut: `${mod}+\``, action: () => settings.setShowTerminal(!settings.showTerminal) },
    { id: 'view:toggle-theme', label: 'Toggle Theme', description: 'Switch dark/light theme', category: 'view', action: () => {
      import('@/stores/use-theme-store').then(({ useThemeStore }) => {
        const t = useThemeStore.getState()
        t.setTheme(t.theme === 'dark' ? 'light' : 'dark')
      })
    }},

    // Agent
    { id: 'agent:send-message', label: 'Send to Agent', description: 'Focus agent input', category: 'agent', shortcut: `${mod}+L`, action: () => window.dispatchEvent(new CustomEvent('command:focus-agent')) },
    { id: 'agent:clear-chat', label: 'Clear Agent Chat', description: 'Clear conversation history', category: 'agent', action: () => agent.clearMessages() },
    { id: 'agent:stop', label: 'Stop Agent', description: 'Cancel agent execution', category: 'agent', shortcut: 'Escape', action: () => {
      import('@/lib/agent-engine').then(({ cancelAgent }) => cancelAgent())
    }},
    { id: 'agent:undo', label: 'Undo Agent Edit', description: 'Undo last agent file edit', category: 'agent', shortcut: `${mod}+Z`, action: () => {
      import('@tauri-apps/api/core').then(({ invoke }) => {
        invoke('undo_last_agent_edit')
      })
    }},
    { id: 'agent:open-settings', label: 'Open Agent Settings', description: 'Configure AI providers and models', category: 'agent', shortcut: `${mod}+,`, action: () => window.dispatchEvent(new CustomEvent('open-settings')) },

    // Terminal
    { id: 'terminal:new', label: 'New Terminal', description: 'Open new terminal tab', category: 'terminal', shortcut: `${mod}+Shift+\``, action: () => {
      import('@/stores/use-terminal-store').then(({ useTerminalStore }) => useTerminalStore.getState().addSession())
    }},
    { id: 'terminal:close', label: 'Close Terminal', description: 'Close current terminal', category: 'terminal', action: () => {
      import('@/stores/use-terminal-store').then(({ useTerminalStore }) => {
        const t = useTerminalStore.getState()
        if (t.activeSessionId) t.removeSession(t.activeSessionId)
      })
    }},

    // Git
    { id: 'git:status', label: 'Git Status', description: 'Show git status', category: 'git', action: () => {
      import('@tauri-apps/api/core').then(({ invoke }) => {
        invoke('execute_agent_tool', { name: 'git_status', arguments: {} }).then((r) => {
          const content = String((r as Record<string, unknown>).content ?? '')
          const msg = { id: `git-${Date.now()}`, role: 'agent' as const, content: `Git Status:\n\`\`\`\n${content}\n\`\`\``, type: 'chat' as const, timestamp: Date.now() }
          agent.addAgentMessage(msg)
        })
      })
    }},
    { id: 'git:diff', label: 'Git Diff', description: 'Show staged changes', category: 'git', action: () => {
      import('@tauri-apps/api/core').then(({ invoke }) => {
        invoke('execute_agent_tool', { name: 'git_diff', arguments: { staged: true } }).then((r) => {
          const content = String((r as Record<string, unknown>).content ?? '')
          const msg = { id: `git-${Date.now()}`, role: 'agent' as const, content: `Git Diff:\n\`\`\`diff\n${content}\n\`\`\``, type: 'chat' as const, timestamp: Date.now() }
          agent.addAgentMessage(msg)
        })
      })
    }},

    // Project
    { id: 'project:lint', label: 'Lint Project', description: 'Run linter on project', category: 'project', action: () => {
      window.dispatchEvent(new CustomEvent('command:agent-task', { detail: 'Lint the project and fix all fixable issues' }))
    }},
    { id: 'project:test', label: 'Run Tests', description: 'Run full test suite', category: 'project', action: () => {
      window.dispatchEvent(new CustomEvent('command:agent-task', { detail: 'Run all tests and fix any failures' }))
    }},
    { id: 'project:build', label: 'Build Project', description: 'Build the project', category: 'project', action: () => {
      window.dispatchEvent(new CustomEvent('command:agent-task', { detail: 'Build the project and fix any build errors' }))
    }},
  ]
}
