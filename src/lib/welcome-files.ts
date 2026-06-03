import { useEditorStore } from '@/stores/use-editor-store'

const WELCOME_CONTENT = `// Welcome to Antigravity — AI Agent Workspace
// This is your code editor. The AI agent lives here with you.

import { useState, useEffect } from 'react'

interface AgentWorkspaceProps {
  projectName: string
  onReady: () => void
}

export function AgentWorkspace({ projectName, onReady }: AgentWorkspaceProps) {
  const [agentStatus, setAgentStatus] = useState<'idle' | 'thinking' | 'coding'>('idle')
  const [files, setFiles] = useState<string[]>([])

  useEffect(() => {
    console.log(\`[Antigravity] Project "\${projectName}" loaded successfully.\`)
    console.log('[Antigravity] AI Agent is ready to assist.')
    onReady()
  }, [projectName, onReady])

  const handleAgentRequest = async (task: string) => {
    setAgentStatus('thinking')
    console.log(\`[Agent] Processing: \${task}\`)
    setAgentStatus('coding')
    setTimeout(() => setAgentStatus('idle'), 2000)
  }

  return (
    <div className="workspace">
      <h1>{projectName}</h1>
      <p>Agent Status: {agentStatus}</p>
      <button onClick={() => handleAgentRequest('Analyze project structure')}>
        Ask Agent
      </button>
    </div>
  )
}
`

const README_CONTENT = `# Antigravity — AI Agent Workspace

Your AI coding agent lives on your computer with its own workspace.

## Features

- **Full Code Editor** — Monaco Editor (same as VS Code)
- **AI Agent Panel** — Chat with your agent, see what it's thinking
- **File Tree** — Browse and manage your project files
- **Terminal** — Built-in xterm.js terminal
- **Search** — Project-wide file search (Ctrl+P)
- **Diff Preview** — See changes before agent applies them

## Getting Started

1. Open a project folder (Ctrl+O)
2. Start chatting with the agent (Ctrl+J)
3. The agent can read, write, and modify files
4. Review diffs before applying changes

## Tech Stack

- Tauri v2 (Rust desktop shell)
- React 19 + TypeScript
- Monaco Editor
- Tailwind CSS + shadcn/ui
- Framer Motion
- Zustand

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| Ctrl+P | Quick file search |
| Ctrl+S | Save file |
| Ctrl+W | Close tab |
| Ctrl+B | Toggle file tree |
| Ctrl+J | Toggle agent panel |
| Ctrl+\` | Toggle terminal |
| Ctrl+O | Open folder |
`

export function openWelcomeFiles() {
  const store = useEditorStore.getState()
  store.openTab({
    id: 'welcome-agent.tsx',
    path: '/welcome-agent.tsx',
    name: 'AgentWorkspace.tsx',
    language: 'typescript',
    isDirty: false,
    content: WELCOME_CONTENT,
  })
  store.openTab({
    id: 'welcome-readme.md',
    path: '/README.md',
    name: 'README.md',
    language: 'markdown',
    isDirty: false,
    content: README_CONTENT,
  })
}
