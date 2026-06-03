# ⚠️ DEPRECATED — This spec describes the original Electron/Codexa architecture.
# The actual project uses Tauri 2 + React. See src/lib/index.ts for the real architecture.
# This file is kept for historical reference only.

# AGENT BUILD SPEC — AI Coding Agent IDE (MVP)
# Version: 1.0 | Target: Claude Code / Devin / any autonomous agent
# Read this entire file before writing a single line of code.

---

## WHAT YOU ARE BUILDING

A desktop AI coding agent IDE — a standalone application that lets developers write code
with an embedded AI agent that can read files, write files, run commands, and chat.

Think: a minimal Cursor or Windsurf. Not a plugin. Not a web app. A native desktop app.

**Name the app:** `Codexa` (you will see this throughout)

---

## RULES FOR THIS AGENT SESSION

1. **Never skip a verification step.** Each phase ends with explicit checks. Run them. If they fail, fix before proceeding.
2. **Never generate placeholder code.** Every function must be implemented. No `// TODO`, no `throw new Error('not implemented')`.
3. **Always run the code you write.** Use your shell tool to execute and verify output.
4. **Ask nothing.** All decisions are made in this spec. Pick the option listed, not your preference.
5. **Commit after every phase.** `git commit -m "Phase N: <description>"` before moving on.
6. **If a package is missing from the spec, use the most popular, actively maintained option.** Document your choice as a comment in `package.json`.

---

## TARGET PLATFORMS

Build and verify on the platform you are currently running on.
The project structure must support macOS, Windows, and Linux — but you only need to produce a working binary for your current OS in this session.

---

## TECHNOLOGY DECISIONS (LOCKED — DO NOT CHANGE)

| Concern | Technology | Why locked |
|---|---|---|
| Desktop framework | **Electron 32** | Faster agent iteration than Tauri. Tauri migration is Phase 4. |
| Frontend | **React 18 + TypeScript 5 + Vite 5** | Fastest iteration, best Monaco support |
| UI styling | **TailwindCSS 3** | Utility-first, no design decisions needed |
| Code editor | **Monaco Editor** (via `@monaco-editor/react`) | Same engine as VS Code |
| Terminal | **xterm.js** + **node-pty** | Standard, GPU-accelerated, full PTY |
| State | **Zustand** | Zero boilerplate |
| IPC | **Electron contextBridge + ipcMain/ipcRenderer** | No raw remote module |
| AI SDK | **Anthropic TypeScript SDK** (`@anthropic-ai/sdk`) | Primary provider |
| Local DB | **better-sqlite3** | Embedded, sync, fast, easy |
| Process runner | **execa** | Better child_process, streams, cross-platform |
| LSP client | **vscode-languageclient** (node) | Phase 2 only |
| Testing | **Vitest** (unit) + **Playwright** (e2e, Phase 3 only) | |

---

## REPOSITORY STRUCTURE

Create this exact structure. Do not invent new top-level directories.

```
codexa/
├── AGENT.md                    ← this file, copied here
├── package.json                ← root workspace (Electron main + shared types)
├── electron.vite.config.ts     ← electron-vite config
├── tsconfig.json               ← root tsconfig
├── tsconfig.node.json          ← node/electron tsconfig
├── tsconfig.web.json           ← renderer tsconfig
├── .env.example                ← ANTHROPIC_API_KEY=, OPENAI_API_KEY=
├── .gitignore
│
├── src/
│   ├── main/                   ← Electron main process (Node.js/Electron APIs)
│   │   ├── index.ts            ← app entry, BrowserWindow creation
│   │   ├── ipc/                ← all ipcMain handlers
│   │   │   ├── index.ts        ← registers all handlers
│   │   │   ├── files.ts        ← file read/write/list/watch
│   │   │   ├── terminal.ts     ← PTY spawn/write/kill
│   │   │   ├── ai.ts           ← LLM API calls (streaming)
│   │   │   ├── project.ts      ← project open/close/index
│   │   │   └── settings.ts     ← read/write user settings
│   │   ├── services/
│   │   │   ├── FileService.ts  ← file system operations
│   │   │   ├── AIService.ts    ← Anthropic + OpenAI gateway
│   │   │   ├── IndexService.ts ← project file indexer
│   │   │   ├── PTYService.ts   ← terminal management
│   │   │   └── DBService.ts    ← SQLite via better-sqlite3
│   │   └── preload.ts          ← contextBridge API surface
│   │
│   └── renderer/               ← React frontend (browser context)
│       ├── index.html
│       ├── main.tsx            ← React entry, providers
│       ├── App.tsx             ← root layout
│       ├── components/
│       │   ├── Editor/
│       │   │   ├── EditorPane.tsx       ← Monaco wrapper
│       │   │   ├── EditorTabs.tsx       ← open file tabs
│       │   │   ├── InlineCompletion.ts  ← ghost text provider
│       │   │   └── DiffView.tsx         ← side-by-side diff
│       │   ├── Sidebar/
│       │   │   ├── FileTree.tsx         ← project file explorer
│       │   │   └── FileTreeNode.tsx
│       │   ├── Chat/
│       │   │   ├── ChatPanel.tsx        ← main chat UI
│       │   │   ├── ChatMessage.tsx      ← single message
│       │   │   ├── ChatInput.tsx        ← input box + send
│       │   │   └── CodeBlock.tsx        ← code block with Apply button
│       │   ├── Terminal/
│       │   │   └── TerminalPanel.tsx    ← xterm.js wrapper
│       │   └── StatusBar/
│       │       └── StatusBar.tsx        ← bottom status bar
│       ├── store/
│       │   ├── editorStore.ts   ← open files, active tab, cursor
│       │   ├── chatStore.ts     ← conversation history, streaming state
│       │   ├── projectStore.ts  ← project path, file tree, index
│       │   └── settingsStore.ts ← API keys, model selection, theme
│       ├── hooks/
│       │   ├── useFileOps.ts    ← file CRUD via IPC
│       │   ├── useAI.ts         ← streaming chat via IPC
│       │   └── useTerminal.ts   ← terminal control via IPC
│       └── types/
│           └── index.ts         ← all shared TypeScript types
│
├── shared/                     ← types shared between main and renderer
│   └── types.ts
│
└── resources/
    └── icon.png                ← app icon (512x512 PNG)
```

---

## PHASE 0 — PROJECT SCAFFOLD

**Goal:** A blank Electron + React app that compiles and opens a window.
**Time budget:** 30 minutes.

### Step 0.1 — Initialize

```bash
mkdir codexa && cd codexa
git init
npm init -y
```

### Step 0.2 — Install all dependencies at once

```bash
# Core Electron + build
npm install --save-dev electron@32 electron-builder electron-vite vite@5
npm install --save-dev typescript@5 @types/node @types/react @types/react-dom

# React + UI
npm install react@18 react-dom@18
npm install -D @vitejs/plugin-react tailwindcss postcss autoprefixer

# Monaco editor
npm install @monaco-editor/react monaco-editor

# Terminal
npm install xterm xterm-addon-fit xterm-addon-web-links
npm install node-pty
npm install --save-dev @types/node-pty

# AI
npm install @anthropic-ai/sdk openai

# Database + filesystem
npm install better-sqlite3
npm install --save-dev @types/better-sqlite3
npm install chokidar execa

# State
npm install zustand

# Utilities
npm install react-markdown remark-gfm rehype-highlight highlight.js
npm install uuid
npm install --save-dev @types/uuid

# Testing
npm install --save-dev vitest @vitest/ui jsdom @testing-library/react
```

### Step 0.3 — Configuration files

Create these files EXACTLY as specified:

**`package.json`** — add these fields to the generated one:
```json
{
  "main": "dist-electron/main/index.js",
  "scripts": {
    "dev": "electron-vite dev",
    "build": "electron-vite build",
    "preview": "electron-vite preview",
    "package": "electron-vite build && electron-builder",
    "test": "vitest run",
    "test:ui": "vitest --ui"
  }
}
```

**`electron.vite.config.ts`**:
```typescript
import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer'),
        '@shared': resolve('shared')
      }
    },
    plugins: [react()],
    css: {
      postcss: {
        plugins: [require('tailwindcss'), require('autoprefixer')]
      }
    }
  }
})
```

**`tsconfig.json`**:
```json
{
  "files": [],
  "references": [
    { "path": "./tsconfig.node.json" },
    { "path": "./tsconfig.web.json" }
  ]
}
```

**`tsconfig.node.json`**:
```json
{
  "extends": "@electron-toolkit/tsconfig/tsconfig.node.json",
  "include": ["electron.vite.config.*", "src/main/**/*", "src/preload/**/*", "shared/**/*"],
  "compilerOptions": {
    "composite": true,
    "types": ["electron-vite/node"]
  }
}
```

**`tsconfig.web.json`**:
```json
{
  "extends": "@electron-toolkit/tsconfig/tsconfig.web.json",
  "include": ["src/renderer/**/*", "shared/**/*"],
  "compilerOptions": {
    "composite": true,
    "baseUrl": ".",
    "paths": {
      "@renderer/*": ["src/renderer/*"],
      "@shared/*": ["shared/*"]
    }
  }
}
```

Install missing tsconfig peer:
```bash
npm install --save-dev @electron-toolkit/tsconfig
```

**`tailwind.config.js`**:
```javascript
/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./src/renderer/**/*.{js,ts,jsx,tsx,html}'],
  theme: {
    extend: {
      colors: {
        'editor-bg': '#1e1e2e',
        'panel-bg': '#181825',
        'sidebar-bg': '#13131f',
        'border': '#313244',
        'accent': '#cba6f7',
        'accent-dim': '#9678c4',
        'text-primary': '#cdd6f4',
        'text-muted': '#6c7086',
        'text-dim': '#45475a',
      },
      fontFamily: {
        mono: ['JetBrains Mono', 'Fira Code', 'Cascadia Code', 'monospace'],
      }
    }
  },
  plugins: []
}
```

### Step 0.4 — Verify Phase 0

```bash
npm run dev
```

**Pass criteria:**
- [ ] Electron window opens
- [ ] No compile errors in terminal
- [ ] Window shows React root (even if blank or "Hello world")
- [ ] DevTools accessible (Cmd+Option+I / F12)

**If it fails:** Check that `src/main/index.ts` creates a BrowserWindow loading the Vite dev server URL (`http://localhost:5173`). This is standard electron-vite setup — check their docs at https://electron-vite.org.

```bash
git add -A && git commit -m "Phase 0: Electron + React scaffold compiling and opening"
```

---

## PHASE 1 — LAYOUT + FILE SYSTEM

**Goal:** A three-panel layout (sidebar, editor, bottom panel) with a real file tree and Monaco editor that opens and edits files.

### Step 1.1 — Shared Types

Create `shared/types.ts` with ALL types used across main and renderer:

```typescript
// All IPC channel names — use these constants everywhere, never raw strings
export const IPC = {
  // Files
  FILE_READ: 'file:read',
  FILE_WRITE: 'file:write',
  FILE_LIST: 'file:list',
  FILE_CREATE: 'file:create',
  FILE_DELETE: 'file:delete',
  FILE_RENAME: 'file:rename',
  FILE_WATCH_START: 'file:watch:start',
  FILE_WATCH_EVENT: 'file:watch:event',       // renderer receives this
  // Project
  PROJECT_OPEN: 'project:open',               // opens OS folder dialog
  PROJECT_CLOSE: 'project:close',
  // Terminal
  TERMINAL_CREATE: 'terminal:create',
  TERMINAL_INPUT: 'terminal:input',
  TERMINAL_OUTPUT: 'terminal:output',         // renderer receives this
  TERMINAL_RESIZE: 'terminal:resize',
  TERMINAL_KILL: 'terminal:kill',
  // AI
  AI_CHAT: 'ai:chat',                         // starts a streaming conversation
  AI_STREAM_TOKEN: 'ai:stream:token',         // renderer receives tokens
  AI_STREAM_DONE: 'ai:stream:done',
  AI_STREAM_ERROR: 'ai:stream:error',
  AI_CANCEL: 'ai:cancel',
  // Settings
  SETTINGS_GET: 'settings:get',
  SETTINGS_SET: 'settings:set',
} as const

export interface FileNode {
  name: string
  path: string                // absolute path
  relativePath: string        // relative to project root
  type: 'file' | 'directory'
  children?: FileNode[]
  extension?: string          // '.ts', '.py', etc.
  size?: number
  modified?: number           // unix timestamp
}

export interface OpenFile {
  path: string
  relativePath: string
  content: string
  language: string            // Monaco language ID
  isDirty: boolean            // has unsaved changes
  cursorLine?: number
  cursorCol?: number
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  isStreaming?: boolean
  contextFiles?: string[]     // file paths included in this message's context
  toolCalls?: ToolCall[]
}

export interface ToolCall {
  id: string
  name: string
  input: Record<string, unknown>
  result?: string
  status: 'pending' | 'running' | 'done' | 'error'
}

export interface Conversation {
  id: string
  title: string
  messages: ChatMessage[]
  createdAt: number
  projectPath?: string
}

export interface ProjectState {
  path: string                // absolute path to root folder
  name: string
  fileTree: FileNode[]
  indexedAt?: number
}

export interface Settings {
  anthropicApiKey: string
  openaiApiKey: string
  defaultModel: ModelId
  theme: 'dark' | 'light'
  fontSize: number
  tabSize: number
  wordWrap: boolean
  completionsEnabled: boolean
  completionsDebounceMs: number
}

export type ModelId =
  | 'claude-sonnet-4-20250514'
  | 'claude-haiku-4-5-20251001'
  | 'gpt-4o'
  | 'gpt-4o-mini'

export interface IPCResult<T = void> {
  success: boolean
  data?: T
  error?: string
}

// IPC payload types
export interface ChatRequest {
  conversationId: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  model: ModelId
  systemPrompt: string
  maxTokens?: number
}

export interface FileWriteRequest {
  path: string
  content: string
}

export interface TerminalCreateRequest {
  id: string
  cwd: string
  shell?: string
}
```

### Step 1.2 — Main Process: FileService

```typescript
// src/main/services/FileService.ts
import fs from 'fs/promises'
import path from 'path'
import { FileNode, IPCResult } from '../../../shared/types'

export class FileService {
  async readFile(filePath: string): Promise<IPCResult<string>> {
    try {
      const content = await fs.readFile(filePath, 'utf-8')
      return { success: true, data: content }
    } catch (e: any) {
      return { success: false, error: e.message }
    }
  }

  async writeFile(filePath: string, content: string): Promise<IPCResult> {
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, content, 'utf-8')
      return { success: true }
    } catch (e: any) {
      return { success: false, error: e.message }
    }
  }

  async createFile(filePath: string): Promise<IPCResult> {
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      await fs.writeFile(filePath, '', 'utf-8')
      return { success: true }
    } catch (e: any) {
      return { success: false, error: e.message }
    }
  }

  async deleteFile(filePath: string): Promise<IPCResult> {
    try {
      const stat = await fs.stat(filePath)
      if (stat.isDirectory()) {
        await fs.rm(filePath, { recursive: true })
      } else {
        await fs.unlink(filePath)
      }
      return { success: true }
    } catch (e: any) {
      return { success: false, error: e.message }
    }
  }

  async listDirectory(rootPath: string, depth = 4): Promise<IPCResult<FileNode[]>> {
    try {
      const nodes = await this.buildTree(rootPath, rootPath, 0, depth)
      return { success: true, data: nodes }
    } catch (e: any) {
      return { success: false, error: e.message }
    }
  }

  private async buildTree(
    rootPath: string,
    currentPath: string,
    currentDepth: number,
    maxDepth: number
  ): Promise<FileNode[]> {
    if (currentDepth >= maxDepth) return []

    const IGNORE = new Set([
      'node_modules', '.git', '.next', 'dist', 'dist-electron',
      '__pycache__', '.DS_Store', '.venv', 'venv', 'target', 'build',
      '.idea', '.vscode', 'coverage', '.nyc_output'
    ])

    const entries = await fs.readdir(currentPath, { withFileTypes: true })
    const nodes: FileNode[] = []

    for (const entry of entries) {
      if (IGNORE.has(entry.name) || entry.name.startsWith('.')) continue

      const fullPath = path.join(currentPath, entry.name)
      const relativePath = path.relative(rootPath, fullPath)
      const stat = await fs.stat(fullPath)

      if (entry.isDirectory()) {
        const children = await this.buildTree(rootPath, fullPath, currentDepth + 1, maxDepth)
        nodes.push({
          name: entry.name,
          path: fullPath,
          relativePath,
          type: 'directory',
          children,
          modified: stat.mtimeMs
        })
      } else {
        nodes.push({
          name: entry.name,
          path: fullPath,
          relativePath,
          type: 'file',
          extension: path.extname(entry.name),
          size: stat.size,
          modified: stat.mtimeMs
        })
      }
    }

    // Sort: directories first, then files, alphabetically within each group
    return nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  }

  getLanguageId(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase()
    const map: Record<string, string> = {
      '.ts': 'typescript', '.tsx': 'typescript',
      '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript',
      '.py': 'python', '.pyw': 'python',
      '.rs': 'rust', '.go': 'go', '.java': 'java',
      '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp',
      '.cs': 'csharp', '.rb': 'ruby', '.php': 'php',
      '.html': 'html', '.htm': 'html',
      '.css': 'css', '.scss': 'scss', '.sass': 'sass', '.less': 'less',
      '.json': 'json', '.jsonc': 'jsonc',
      '.yaml': 'yaml', '.yml': 'yaml',
      '.toml': 'ini', '.ini': 'ini', '.cfg': 'ini',
      '.md': 'markdown', '.mdx': 'markdown',
      '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
      '.sql': 'sql', '.graphql': 'graphql',
      '.xml': 'xml', '.svg': 'xml',
      '.dockerfile': 'dockerfile',
    }
    return map[ext] ?? 'plaintext'
  }
}
```

### Step 1.3 — Main Process: IPC Handlers

Create `src/main/ipc/files.ts` — register ALL file IPC handlers. Pattern:

```typescript
import { ipcMain, dialog } from 'electron'
import { IPC } from '../../../shared/types'
import { FileService } from '../services/FileService'
import chokidar, { FSWatcher } from 'chokidar'

const fileService = new FileService()
const watchers = new Map<string, FSWatcher>()

export function registerFileHandlers(mainWindow: Electron.BrowserWindow) {
  ipcMain.handle(IPC.FILE_READ, async (_, filePath: string) => {
    return fileService.readFile(filePath)
  })

  ipcMain.handle(IPC.FILE_WRITE, async (_, { path, content }) => {
    return fileService.writeFile(path, content)
  })

  ipcMain.handle(IPC.FILE_CREATE, async (_, filePath: string) => {
    return fileService.createFile(filePath)
  })

  ipcMain.handle(IPC.FILE_DELETE, async (_, filePath: string) => {
    return fileService.deleteFile(filePath)
  })

  ipcMain.handle(IPC.FILE_LIST, async (_, rootPath: string) => {
    return fileService.listDirectory(rootPath)
  })

  ipcMain.handle(IPC.PROJECT_OPEN, async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths.length) return { success: false }
    const projectPath = result.filePaths[0]
    const tree = await fileService.listDirectory(projectPath)
    return { success: true, data: { path: projectPath, tree: tree.data } }
  })

  ipcMain.handle(IPC.FILE_WATCH_START, (_, rootPath: string) => {
    if (watchers.has(rootPath)) return
    const watcher = chokidar.watch(rootPath, {
      ignored: /(node_modules|\.git|dist|dist-electron)/,
      persistent: true,
      ignoreInitial: true,
    })
    watcher.on('all', (event, filePath) => {
      mainWindow.webContents.send(IPC.FILE_WATCH_EVENT, { event, path: filePath })
    })
    watchers.set(rootPath, watcher)
  })
}
```

Create `src/main/ipc/project.ts` — project state persistence in SQLite.
Create `src/main/ipc/settings.ts` — settings read/write.

### Step 1.4 — Preload

```typescript
// src/main/preload.ts
import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../../shared/types'

const api = {
  // Invoke: request/response
  invoke: <T>(channel: string, ...args: unknown[]): Promise<T> => {
    const validChannels = Object.values(IPC)
    if (!validChannels.includes(channel as any)) {
      throw new Error(`Invalid IPC channel: ${channel}`)
    }
    return ipcRenderer.invoke(channel, ...args)
  },
  // Listen: renderer receives events from main
  on: (channel: string, callback: (...args: unknown[]) => void) => {
    ipcRenderer.on(channel, (_, ...args) => callback(...args))
    return () => ipcRenderer.removeAllListeners(channel)
  },
  off: (channel: string) => ipcRenderer.removeAllListeners(channel),
}

contextBridge.exposeInMainWorld('codexa', api)

// Type declaration for renderer
export type CodexaAPI = typeof api
```

Add to `src/renderer/types/index.ts`:
```typescript
import type { CodexaAPI } from '../../main/preload'
declare global {
  interface Window {
    codexa: CodexaAPI
  }
}
```

### Step 1.5 — Zustand Stores

**`src/renderer/store/editorStore.ts`** — manages all open files and the active tab:
```typescript
import { create } from 'zustand'
import { OpenFile } from '../../../shared/types'

interface EditorStore {
  openFiles: OpenFile[]
  activeFilePath: string | null
  openFile: (file: OpenFile) => void
  closeFile: (path: string) => void
  setActiveFile: (path: string) => void
  updateFileContent: (path: string, content: string) => void
  markFileSaved: (path: string) => void
  markFileDirty: (path: string) => void
}

export const useEditorStore = create<EditorStore>((set, get) => ({
  openFiles: [],
  activeFilePath: null,

  openFile: (file) => set(state => {
    const exists = state.openFiles.find(f => f.path === file.path)
    if (exists) return { activeFilePath: file.path }
    return {
      openFiles: [...state.openFiles, file],
      activeFilePath: file.path
    }
  }),

  closeFile: (path) => set(state => {
    const remaining = state.openFiles.filter(f => f.path !== path)
    const newActive = state.activeFilePath === path
      ? remaining[remaining.length - 1]?.path ?? null
      : state.activeFilePath
    return { openFiles: remaining, activeFilePath: newActive }
  }),

  setActiveFile: (path) => set({ activeFilePath: path }),

  updateFileContent: (path, content) => set(state => ({
    openFiles: state.openFiles.map(f =>
      f.path === path ? { ...f, content, isDirty: true } : f
    )
  })),

  markFileSaved: (path) => set(state => ({
    openFiles: state.openFiles.map(f =>
      f.path === path ? { ...f, isDirty: false } : f
    )
  })),

  markFileDirty: (path) => set(state => ({
    openFiles: state.openFiles.map(f =>
      f.path === path ? { ...f, isDirty: true } : f
    )
  })),
}))
```

Create similar stores for `chatStore.ts`, `projectStore.ts`, `settingsStore.ts`.

### Step 1.6 — UI Layout

The main layout is a horizontal split: sidebar (240px fixed) | editor (flex-1) | chat panel (320px, toggleable).
Below editor: terminal panel (200px, toggleable).

```
┌─────────────────────────────────────────────────────────────┐
│ TitleBar (drag region, window controls on macOS)            │
├──────────┬──────────────────────────────┬───────────────────┤
│          │ EditorTabs                   │                   │
│  File    │──────────────────────────────│                   │
│  Tree    │                              │  Chat Panel       │
│          │  Monaco Editor               │  (GPT/Claude)     │
│  240px   │  (flex-1)                    │  320px            │
│          │                              │                   │
│          ├──────────────────────────────│                   │
│          │ Terminal Panel (200px)        │                   │
└──────────┴──────────────────────────────┴───────────────────┘
│ StatusBar                                                    │
└─────────────────────────────────────────────────────────────┘
```

Implement `src/renderer/App.tsx` with this layout using CSS grid:
```tsx
<div className="h-screen w-screen grid grid-rows-[auto,1fr,auto] bg-editor-bg text-text-primary overflow-hidden">
  <TitleBar />
  <div className="grid grid-cols-[240px,1fr,320px] overflow-hidden">
    <Sidebar />
    <div className="grid grid-rows-[auto,1fr,200px] overflow-hidden">
      <EditorTabs />
      <EditorPane />
      <TerminalPanel />
    </div>
    <ChatPanel />
  </div>
  <StatusBar />
</div>
```

### Step 1.7 — FileTree Component

Implement `src/renderer/components/Sidebar/FileTree.tsx`:
- Renders recursive `FileNode` tree
- Clicking a file: calls `window.codexa.invoke(IPC.FILE_READ, node.path)`, opens in editor
- Directory nodes: toggle expanded/collapsed on click
- File icons: map extension to emoji or simple icon (▸ for dirs, 📄 for files — or use simple colored squares by type)
- Right-click context menu: New File, New Folder, Rename, Delete (use browser `contextmenu` event, render a simple `<ul>` positioned absolutely)
- Show `.` files (like `.env`, `.gitignore`) — they are useful

### Step 1.8 — Monaco EditorPane

```tsx
// src/renderer/components/Editor/EditorPane.tsx
import Editor, { useMonaco } from '@monaco-editor/react'
import { useEditorStore } from '../../store/editorStore'
import { IPC } from '../../../../shared/types'

export function EditorPane() {
  const { openFiles, activeFilePath, updateFileContent, markFileSaved } = useEditorStore()
  const activeFile = openFiles.find(f => f.path === activeFilePath)
  const monaco = useMonaco()

  // Cmd+S / Ctrl+S to save
  useEffect(() => {
    if (!monaco || !activeFile) return
    const disposable = monaco.editor.addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS,
      async () => {
        await window.codexa.invoke(IPC.FILE_WRITE, {
          path: activeFile.path,
          content: activeFile.content
        })
        markFileSaved(activeFile.path)
      }
    )
    return () => disposable?.dispose()
  }, [monaco, activeFile])

  if (!activeFile) {
    return (
      <div className="flex items-center justify-center h-full text-text-muted text-sm">
        Open a file to start editing
      </div>
    )
  }

  return (
    <Editor
      height="100%"
      language={activeFile.language}
      value={activeFile.content}
      theme="vs-dark"
      onChange={(value) => {
        if (value !== undefined) updateFileContent(activeFile.path, value)
      }}
      options={{
        fontSize: 14,
        fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
        fontLigatures: true,
        minimap: { enabled: true },
        scrollBeyondLastLine: false,
        wordWrap: 'off',
        lineNumbers: 'on',
        glyphMargin: true,
        folding: true,
        automaticLayout: true,
        tabSize: 2,
        insertSpaces: true,
        formatOnSave: true,
        suggestOnTriggerCharacters: true,
      }}
    />
  )
}
```

### Step 1.9 — Verify Phase 1

Run `npm run dev` and manually verify:
- [ ] Clicking "Open Folder" shows OS folder picker
- [ ] File tree renders the selected project's files
- [ ] Clicking a file opens it in Monaco with correct syntax highlighting
- [ ] Editing content and pressing Cmd+S saves the file (check with `cat` in terminal)
- [ ] Closing a tab removes it, switching tabs restores cursor position
- [ ] File tree respects the ignore list (no node_modules shown)
- [ ] App doesn't crash when opening a project with 1000+ files

```bash
git add -A && git commit -m "Phase 1: File system, file tree, Monaco editor working"
```

---

## PHASE 2 — AI CHAT + STREAMING

**Goal:** A working chat panel where the user can talk to Claude or GPT-4o, with streaming responses, and the current file's content automatically included in context.

### Step 2.1 — AIService

```typescript
// src/main/services/AIService.ts
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { ChatRequest, ModelId } from '../../../shared/types'
import { BrowserWindow } from 'electron'
import { IPC } from '../../../shared/types'

export class AIService {
  private anthropic: Anthropic | null = null
  private openai: OpenAI | null = null
  private activeStreams = new Map<string, AbortController>()

  setAnthropicKey(key: string) {
    this.anthropic = new Anthropic({ apiKey: key })
  }

  setOpenAIKey(key: string) {
    this.openai = new OpenAI({ apiKey: key })
  }

  async streamChat(
    request: ChatRequest,
    mainWindow: BrowserWindow
  ): Promise<void> {
    const controller = new AbortController()
    this.activeStreams.set(request.conversationId, controller)

    try {
      if (request.model.startsWith('claude-')) {
        await this.streamAnthropic(request, mainWindow, controller.signal)
      } else {
        await this.streamOpenAI(request, mainWindow, controller.signal)
      }
    } catch (e: any) {
      if (e.name !== 'AbortError') {
        mainWindow.webContents.send(IPC.AI_STREAM_ERROR, {
          conversationId: request.conversationId,
          error: e.message
        })
      }
    } finally {
      this.activeStreams.delete(request.conversationId)
      mainWindow.webContents.send(IPC.AI_STREAM_DONE, {
        conversationId: request.conversationId
      })
    }
  }

  private async streamAnthropic(
    request: ChatRequest,
    mainWindow: BrowserWindow,
    signal: AbortSignal
  ) {
    if (!this.anthropic) throw new Error('Anthropic API key not set')

    const stream = await this.anthropic.messages.stream({
      model: request.model,
      max_tokens: request.maxTokens ?? 4096,
      system: request.systemPrompt,
      messages: request.messages.map(m => ({
        role: m.role,
        content: m.content
      }))
    })

    for await (const event of stream) {
      if (signal.aborted) break
      if (
        event.type === 'content_block_delta' &&
        event.delta.type === 'text_delta'
      ) {
        mainWindow.webContents.send(IPC.AI_STREAM_TOKEN, {
          conversationId: request.conversationId,
          token: event.delta.text
        })
      }
    }
  }

  private async streamOpenAI(
    request: ChatRequest,
    mainWindow: BrowserWindow,
    signal: AbortSignal
  ) {
    if (!this.openai) throw new Error('OpenAI API key not set')

    const stream = await this.openai.chat.completions.create({
      model: request.model,
      stream: true,
      max_tokens: request.maxTokens ?? 4096,
      messages: [
        { role: 'system', content: request.systemPrompt },
        ...request.messages
      ]
    }, { signal })

    for await (const chunk of stream) {
      const token = chunk.choices[0]?.delta?.content
      if (token) {
        mainWindow.webContents.send(IPC.AI_STREAM_TOKEN, {
          conversationId: request.conversationId,
          token
        })
      }
    }
  }

  cancelStream(conversationId: string) {
    const controller = this.activeStreams.get(conversationId)
    if (controller) {
      controller.abort()
      this.activeStreams.delete(conversationId)
    }
  }
}
```

### Step 2.2 — AI IPC Handler

Register in `src/main/ipc/ai.ts`:
```typescript
ipcMain.handle(IPC.AI_CHAT, async (_, request: ChatRequest) => {
  await aiService.streamChat(request, mainWindow)
  return { success: true }
})

ipcMain.handle(IPC.AI_CANCEL, (_, conversationId: string) => {
  aiService.cancelStream(conversationId)
  return { success: true }
})
```

### Step 2.3 — System Prompt Builder

```typescript
// src/renderer/lib/buildSystemPrompt.ts
import { OpenFile, ProjectState } from '../../../shared/types'

export function buildSystemPrompt(
  project: ProjectState | null,
  activeFile: OpenFile | null
): string {
  const parts: string[] = []

  parts.push(`You are Codexa, an expert AI coding assistant embedded in a desktop IDE.
You help developers understand, write, debug, and improve code.
Be direct, concise, and technically precise.
When suggesting code changes, output complete, working code blocks.`)

  if (project) {
    parts.push(`\n## Current Project
Name: ${project.name}
Path: ${project.path}`)
  }

  if (activeFile) {
    const lineCount = activeFile.content.split('\n').length
    parts.push(`\n## Active File
Path: ${activeFile.relativePath}
Language: ${activeFile.language}
Lines: ${lineCount}

\`\`\`${activeFile.language}
${activeFile.content.slice(0, 8000)}${activeFile.content.length > 8000 ? '\n... (truncated)' : ''}
\`\`\``)
  }

  parts.push(`\n## Instructions
- When writing code, use complete working examples
- If asked to fix something, explain what was wrong and why your fix works
- If you're unsure about something, say so
- You can see the full active file content above — reference specific line numbers when relevant`)

  return parts.join('\n')
}
```

### Step 2.4 — Chat Panel UI

Implement `src/renderer/components/Chat/ChatPanel.tsx` with:

```tsx
// Key structure:
// - Header: "Codexa AI" title + model selector dropdown + clear button
// - Message list: scrollable, auto-scrolls to bottom on new token
// - Each message: role badge (You / Codexa), markdown-rendered content
// - Code blocks: syntax highlighted, Copy button, "Apply to File" button
//   (Apply: finds the active file and proposes replacing selection or appending)
// - Input area: textarea (auto-grow, max 6 lines), Send button, streaming indicator
// - Cancel button: appears during streaming

// Streaming state in chatStore:
// isStreaming: boolean
// streamingMessageId: string | null
// When AI_STREAM_TOKEN arrives: append token to the streaming message's content
// When AI_STREAM_DONE: mark isStreaming = false, streamingMessageId = null
```

Full implementation requirements:
- Messages auto-scroll to bottom as tokens arrive (use `useRef` + `scrollIntoView`)
- Show a blinking cursor at the end of the streaming message
- `ReactMarkdown` with `remark-gfm` for markdown rendering
- Code blocks: use `highlight.js` for syntax highlighting
- "Apply to File" on a code block: calls `window.codexa.invoke(IPC.FILE_WRITE, ...)` with the code block content — but ONLY if the active file's language matches. Prompt user to confirm.
- Textarea: Enter sends (not newline), Shift+Enter inserts newline
- Empty message does not send

### Step 2.5 — useAI Hook

```typescript
// src/renderer/hooks/useAI.ts
import { useChatStore } from '../store/chatStore'
import { useEditorStore } from '../store/editorStore'
import { useProjectStore } from '../store/projectStore'
import { buildSystemPrompt } from '../lib/buildSystemPrompt'
import { IPC, ChatMessage } from '../../../shared/types'
import { v4 as uuid } from 'uuid'

export function useAI() {
  const { conversations, activeConversationId, addMessage, appendToken, finishStreaming, setStreaming } = useChatStore()
  const { openFiles, activeFilePath } = useEditorStore()
  const { project } = useProjectStore()

  const activeFile = openFiles.find(f => f.path === activeFilePath) ?? null
  const conversation = conversations.find(c => c.id === activeConversationId)

  // Listen for stream events
  useEffect(() => {
    const offToken = window.codexa.on(IPC.AI_STREAM_TOKEN, ({ conversationId, token }) => {
      if (conversationId === activeConversationId) {
        appendToken(conversationId, token)
      }
    })
    const offDone = window.codexa.on(IPC.AI_STREAM_DONE, ({ conversationId }) => {
      finishStreaming(conversationId)
    })
    const offError = window.codexa.on(IPC.AI_STREAM_ERROR, ({ conversationId, error }) => {
      finishStreaming(conversationId)
      // Show error in chat
    })
    return () => { offToken(); offDone(); offError() }
  }, [activeConversationId])

  const sendMessage = async (content: string) => {
    if (!conversation || !content.trim()) return

    const userMessage: ChatMessage = {
      id: uuid(),
      role: 'user',
      content,
      timestamp: Date.now(),
    }

    addMessage(conversation.id, userMessage)
    setStreaming(conversation.id, true)

    // Add placeholder assistant message
    const assistantId = uuid()
    addMessage(conversation.id, {
      id: assistantId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
      isStreaming: true,
    })

    const systemPrompt = buildSystemPrompt(project, activeFile)

    await window.codexa.invoke(IPC.AI_CHAT, {
      conversationId: conversation.id,
      messages: [...conversation.messages, userMessage].map(m => ({
        role: m.role,
        content: m.content
      })),
      model: 'claude-sonnet-4-20250514', // from settings store
      systemPrompt,
      maxTokens: 4096,
    })
  }

  const cancelStream = () => {
    if (!activeConversationId) return
    window.codexa.invoke(IPC.AI_CANCEL, activeConversationId)
  }

  return { sendMessage, cancelStream, conversation }
}
```

### Step 2.6 — Settings Screen

Create a settings modal (Cmd+, to open):
- Anthropic API key input (masked, with "Test" button)
- OpenAI API key input (masked, with "Test" button)
- Default model selector
- Font size slider
- Tab size selector
- Completions toggle

Settings are stored via `IPC.SETTINGS_SET` → main process → SQLite.

### Step 2.7 — Verify Phase 2

```bash
# Set a real API key first
export ANTHROPIC_API_KEY="sk-ant-..."
npm run dev
```

- [ ] Settings modal opens with Cmd+,
- [ ] API key can be entered and saved
- [ ] Sending a message in chat shows it immediately (user bubble)
- [ ] AI response streams token-by-token (visible progressive rendering)
- [ ] The active file's code is included in the system prompt (ask "what does this file do?" with a file open)
- [ ] Cancel button stops the stream
- [ ] Starting a new conversation clears the history
- [ ] Switching to a different open file and asking the AI confirms it sees the new file

```bash
git add -A && git commit -m "Phase 2: AI chat with streaming, context injection working"
```

---

## PHASE 3 — TERMINAL + INLINE COMPLETIONS

**Goal:** A working integrated terminal and ghost-text inline completions in the editor.

### Step 3.1 — PTYService

```typescript
// src/main/services/PTYService.ts
import * as pty from 'node-pty'
import { BrowserWindow } from 'electron'
import { IPC } from '../../../shared/types'
import os from 'os'

export class PTYService {
  private terminals = new Map<string, pty.IPty>()

  create(id: string, cwd: string, mainWindow: BrowserWindow) {
    const shell = process.platform === 'win32'
      ? 'powershell.exe'
      : (process.env.SHELL ?? '/bin/zsh')

    const terminal = pty.spawn(shell, [], {
      name: 'xterm-color',
      cols: 80,
      rows: 24,
      cwd,
      env: { ...process.env }
    })

    terminal.onData(data => {
      mainWindow.webContents.send(IPC.TERMINAL_OUTPUT, { id, data })
    })

    this.terminals.set(id, terminal)
    return { success: true }
  }

  write(id: string, data: string) {
    this.terminals.get(id)?.write(data)
  }

  resize(id: string, cols: number, rows: number) {
    this.terminals.get(id)?.resize(cols, rows)
  }

  kill(id: string) {
    this.terminals.get(id)?.kill()
    this.terminals.delete(id)
  }

  killAll() {
    this.terminals.forEach(t => t.kill())
    this.terminals.clear()
  }
}
```

### Step 3.2 — TerminalPanel Component

```tsx
// src/renderer/components/Terminal/TerminalPanel.tsx
import { useEffect, useRef } from 'react'
import { Terminal } from 'xterm'
import { FitAddon } from 'xterm-addon-fit'
import { WebLinksAddon } from 'xterm-addon-web-links'
import { IPC } from '../../../../shared/types'
import { useProjectStore } from '../../store/projectStore'
import 'xterm/css/xterm.css'

const TERM_ID = 'main'

export function TerminalPanel() {
  const terminalRef = useRef<HTMLDivElement>(null)
  const xtermRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const { project } = useProjectStore()

  useEffect(() => {
    if (!terminalRef.current || xtermRef.current) return

    const term = new Terminal({
      theme: {
        background: '#13131f',
        foreground: '#cdd6f4',
        cursor: '#cba6f7',
        selectionBackground: '#313244',
        black: '#45475a', red: '#f38ba8', green: '#a6e3a1',
        yellow: '#f9e2af', blue: '#89b4fa', magenta: '#cba6f7',
        cyan: '#94e2d5', white: '#bac2de',
      },
      fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
      fontSize: 13,
      cursorBlink: true,
      allowTransparency: true,
    })

    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.loadAddon(new WebLinksAddon())
    term.open(terminalRef.current)
    fitAddon.fit()

    xtermRef.current = term
    fitRef.current = fitAddon

    // Create PTY
    window.codexa.invoke(IPC.TERMINAL_CREATE, {
      id: TERM_ID,
      cwd: project?.path ?? process.env.HOME ?? '/'
    })

    // Forward typed input to PTY
    term.onData(data => {
      window.codexa.invoke(IPC.TERMINAL_INPUT, { id: TERM_ID, data })
    })

    // Receive PTY output
    const off = window.codexa.on(IPC.TERMINAL_OUTPUT, ({ id, data }) => {
      if (id === TERM_ID) term.write(data)
    })

    // Resize observer
    const observer = new ResizeObserver(() => {
      fitAddon.fit()
      window.codexa.invoke(IPC.TERMINAL_RESIZE, {
        id: TERM_ID,
        cols: term.cols,
        rows: term.rows
      })
    })
    observer.observe(terminalRef.current)

    return () => {
      off()
      observer.disconnect()
      term.dispose()
      xtermRef.current = null
      window.codexa.invoke(IPC.TERMINAL_KILL, TERM_ID)
    }
  }, [])

  return (
    <div className="h-full bg-sidebar-bg border-t border-border overflow-hidden">
      <div className="flex items-center h-7 px-3 border-b border-border">
        <span className="text-xs text-text-muted font-mono">Terminal</span>
      </div>
      <div ref={terminalRef} className="h-[calc(100%-28px)]" />
    </div>
  )
}
```

### Step 3.3 — Inline Completions

Register a Monaco inline completion provider that debounces, sends the current file + cursor position to the AI, and returns a ghost text suggestion:

```typescript
// src/renderer/components/Editor/InlineCompletion.ts
import type * as Monaco from 'monaco-editor'
import { IPC, ChatRequest } from '../../../../shared/types'

export function registerInlineCompletions(
  monaco: typeof Monaco,
  getActiveFile: () => { path: string; language: string; content: string } | null,
  getSettings: () => { completionsEnabled: boolean; anthropicApiKey: string }
) {
  return monaco.languages.registerInlineCompletionsProvider('*', {
    provideInlineCompletions: async (model, position, context, token) => {
      const settings = getSettings()
      if (!settings.completionsEnabled || !settings.anthropicApiKey) {
        return { items: [] }
      }

      const activeFile = getActiveFile()
      if (!activeFile) return { items: [] }

      // Get text before cursor (last 2000 chars) and after (next 500)
      const fullContent = model.getValue()
      const offset = model.getOffsetAt(position)
      const prefix = fullContent.slice(Math.max(0, offset - 2000), offset)
      const suffix = fullContent.slice(offset, Math.min(fullContent.length, offset + 500))

      // Don't complete if at a blank line after a blank line (user is thinking)
      const lastLine = prefix.split('\n').pop() ?? ''
      if (lastLine.trim() === '') return { items: [] }

      const prompt = `<file_context>
Language: ${activeFile.language}
File: ${activeFile.path}
</file_context>

Complete the code at the cursor. Output ONLY the completion text, no explanation, no markdown.
The completion should be 1-5 lines maximum.

<prefix>${prefix}</prefix>
<suffix>${suffix}</suffix>
<cursor_position>HERE</cursor_position>`

      try {
        // Use a simple non-streaming completion for inline suggestions
        // Returns immediately with a short completion
        let completion = ''
        // ... call AI service synchronously via IPC
        // For Phase 3, implement a simpler ipcRenderer.sendSync or use invoke with timeout

        if (!completion || token.isCancellationRequested) return { items: [] }

        return {
          items: [{
            insertText: completion,
            range: new monaco.Range(
              position.lineNumber,
              position.column,
              position.lineNumber,
              position.column
            )
          }]
        }
      } catch {
        return { items: [] }
      }
    },
    freeInlineCompletions: () => {}
  })
}
```

Add a debounce wrapper: completions only trigger 400ms after the user stops typing.

### Step 3.4 — Verify Phase 3

- [ ] Terminal opens and shows a working shell prompt
- [ ] Can run `ls`, `pwd`, `git status` in the terminal
- [ ] Terminal output is colored (ANSI colors render)
- [ ] Terminal resizes when the panel is resized
- [ ] Typing in the editor triggers ghost text after 400ms pause
- [ ] Tab accepts the ghost text completion
- [ ] Escape dismisses the ghost text

```bash
git add -A && git commit -m "Phase 3: Terminal PTY and inline completions working"
```

---

## PHASE 4 — AGENT MODE

**Goal:** A "Run Agent" button that lets the user give a multi-step task. The agent can read files, write files, and run commands autonomously, with each step visible in the UI.

### Step 4.1 — Agent Orchestrator

```typescript
// src/main/services/AgentService.ts
// Implements a ReAct loop with Anthropic tool_use

import Anthropic from '@anthropic-ai/sdk'
import { FileService } from './FileService'
import { BrowserWindow } from 'electron'
import { IPC } from '../../../shared/types'
import { execa } from 'execa'
import path from 'path'

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'read_file',
    description: 'Read the content of a file at the given path',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or project-relative file path' }
      },
      required: ['path']
    }
  },
  {
    name: 'write_file',
    description: 'Write content to a file, creating it if it does not exist',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path' },
        content: { type: 'string', description: 'Full file content to write' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'run_command',
    description: 'Run a shell command in the project directory and return its output',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run' },
        cwd: { type: 'string', description: 'Working directory (defaults to project root)' }
      },
      required: ['command']
    }
  },
  {
    name: 'list_directory',
    description: 'List files and directories at a path',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path' }
      },
      required: ['path']
    }
  },
  {
    name: 'search_files',
    description: 'Search for text across all files in the project using ripgrep',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regex to search for' },
        filePattern: { type: 'string', description: 'Optional glob pattern like "*.ts"' }
      },
      required: ['query']
    }
  },
  {
    name: 'task_complete',
    description: 'Call this when the task is fully complete. Provide a summary of what was done.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Summary of changes made' }
      },
      required: ['summary']
    }
  }
]

export class AgentService {
  private anthropic: Anthropic
  private fileService: FileService
  private projectRoot: string
  private abortController: AbortController | null = null

  constructor(apiKey: string, projectRoot: string) {
    this.anthropic = new Anthropic({ apiKey })
    this.fileService = new FileService()
    this.projectRoot = projectRoot
  }

  async runTask(
    task: string,
    conversationId: string,
    mainWindow: BrowserWindow,
    maxSteps = 20
  ): Promise<void> {
    this.abortController = new AbortController()

    const emit = (event: string, data: object) => {
      mainWindow.webContents.send(event, { conversationId, ...data })
    }

    const messages: Anthropic.MessageParam[] = [
      { role: 'user', content: task }
    ]

    const systemPrompt = `You are Codexa, an autonomous AI coding agent.
Your project root is: ${this.projectRoot}

You have tools to read files, write files, run commands, search, and list directories.
Work step by step. Read before you write. Verify your work by reading back what you wrote.
Always resolve paths relative to the project root: ${this.projectRoot}

When you have completed the task, call task_complete with a clear summary.
If you encounter an error, try to fix it. After 3 failures on the same step, stop and explain.`

    for (let step = 0; step < maxSteps; step++) {
      if (this.abortController.signal.aborted) break

      emit('agent:thinking', { step })

      const response = await this.anthropic.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4096,
        system: systemPrompt,
        tools: TOOLS,
        messages
      })

      // Add assistant response to history
      messages.push({ role: 'assistant', content: response.content })

      // Emit all text blocks
      for (const block of response.content) {
        if (block.type === 'text' && block.text) {
          emit('agent:thought', { text: block.text })
        }
      }

      // Check stop reason
      if (response.stop_reason === 'end_turn') {
        emit('agent:done', { reason: 'end_turn' })
        break
      }

      if (response.stop_reason !== 'tool_use') break

      // Execute all tool calls
      const toolResults: Anthropic.ToolResultBlockParam[] = []

      for (const block of response.content) {
        if (block.type !== 'tool_use') continue

        emit('agent:tool_call', {
          toolId: block.id,
          toolName: block.name,
          toolInput: block.input
        })

        const result = await this.executeTool(
          block.name,
          block.input as Record<string, string>
        )

        emit('agent:tool_result', {
          toolId: block.id,
          toolName: block.name,
          result: result.slice(0, 2000) // truncate for UI
        })

        // Check for task_complete
        if (block.name === 'task_complete') {
          emit('agent:done', { summary: (block.input as any).summary })
          return
        }

        toolResults.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: result
        })
      }

      // Add tool results to history
      messages.push({ role: 'user', content: toolResults })
    }

    emit('agent:done', { reason: 'max_steps' })
  }

  private async executeTool(
    name: string,
    input: Record<string, string>
  ): Promise<string> {
    const resolvePath = (p: string) =>
      path.isAbsolute(p) ? p : path.join(this.projectRoot, p)

    switch (name) {
      case 'read_file': {
        const result = await this.fileService.readFile(resolvePath(input.path))
        return result.success ? result.data! : `Error: ${result.error}`
      }
      case 'write_file': {
        const result = await this.fileService.writeFile(resolvePath(input.path), input.content)
        return result.success ? `Successfully wrote ${input.path}` : `Error: ${result.error}`
      }
      case 'list_directory': {
        const result = await this.fileService.listDirectory(resolvePath(input.path), 2)
        if (!result.success) return `Error: ${result.error}`
        const format = (nodes: any[], indent = 0): string =>
          nodes.map(n => `${'  '.repeat(indent)}${n.type === 'directory' ? '📁' : '📄'} ${n.name}${
            n.children ? '\n' + format(n.children, indent + 1) : ''
          }`).join('\n')
        return format(result.data ?? [])
      }
      case 'run_command': {
        try {
          const { stdout, stderr } = await execa(input.command, {
            shell: true,
            cwd: input.cwd ? resolvePath(input.cwd) : this.projectRoot,
            timeout: 30000
          })
          return [stdout, stderr].filter(Boolean).join('\n') || '(no output)'
        } catch (e: any) {
          return `Error (exit ${e.exitCode}): ${e.stderr || e.message}`
        }
      }
      case 'search_files': {
        try {
          const args = ['--json', '-l', input.query]
          if (input.filePattern) args.push('--glob', input.filePattern)
          const { stdout } = await execa('rg', [...args, this.projectRoot], {
            timeout: 10000
          })
          const files = stdout.split('\n').filter(Boolean).map(line => {
            try { return JSON.parse(line).data?.path?.text ?? line } catch { return line }
          })
          return files.slice(0, 20).join('\n') || 'No matches found'
        } catch (e: any) {
          return e.exitCode === 1 ? 'No matches found' : `Error: ${e.message}`
        }
      }
      default:
        return `Unknown tool: ${name}`
    }
  }

  cancel() {
    this.abortController?.abort()
  }
}
```

### Step 4.2 — Agent UI

Add an "Agent" tab to the chat panel or a separate panel. It shows:
- A text input for the task description
- A "Run" button (becomes "Stop" during execution)
- A step-by-step log:
  - 💭 Thinking... (when `agent:thinking` event arrives)
  - 🔧 Tool: `read_file("src/index.ts")` (when `agent:tool_call` arrives)
  - ✅ Result: (first 200 chars of result) (when `agent:tool_result` arrives)
  - 💬 Thought text (when `agent:thought` arrives)
  - ✅ Done: summary (when `agent:done` arrives)

After agent writes a file, trigger a file tree refresh and reload the file in the editor if it's open.

### Step 4.3 — Verify Phase 4

Test with a real task on a real project (use the `codexa` repo itself):

```
Task: "Read the package.json and create a CONTRIBUTING.md that lists the dev dependencies and explains how to run tests and start the dev server"
```

- [ ] Agent reads package.json (tool call visible in UI)
- [ ] Agent writes CONTRIBUTING.md (tool call visible in UI)
- [ ] CONTRIBUTING.md appears in the file tree
- [ ] Opening CONTRIBUTING.md in editor shows the generated content
- [ ] "Stop" button cancels the agent mid-task

```bash
git add -A && git commit -m "Phase 4: Agent mode with tool use working"
```

---

## PACKAGING

After all phases pass verification, package the app:

```bash
# macOS
npm run package -- --mac

# Windows (from Windows only)
npm run package -- --win

# Linux
npm run package -- --linux
```

Add to `package.json` under `"build"`:
```json
{
  "build": {
    "appId": "com.codexa.app",
    "productName": "Codexa",
    "directories": { "output": "release" },
    "files": ["dist-electron/**/*", "dist/**/*"],
    "mac": {
      "category": "public.app-category.developer-tools",
      "target": [{ "target": "dmg", "arch": ["x64", "arm64"] }]
    },
    "win": {
      "target": [{ "target": "nsis", "arch": ["x64"] }]
    },
    "linux": {
      "target": [{ "target": "AppImage", "arch": ["x64"] }]
    }
  }
}
```

---

## WHAT SUCCESS LOOKS LIKE

After completing all phases, you will have:

1. ✅ A native desktop application that installs and runs on macOS/Windows/Linux
2. ✅ A Monaco code editor with syntax highlighting for 30+ languages
3. ✅ A real file system explorer with watch-based live refresh
4. ✅ A real integrated terminal with full PTY (colors, interactive programs)
5. ✅ Streaming AI chat with Claude and GPT-4o, with the active file as context
6. ✅ Inline ghost-text completions
7. ✅ An autonomous agent that can read, write, search, and run commands

This is a working, installable, real AI coding agent IDE.

---

## WHAT IS NOT IN SCOPE (DO NOT IMPLEMENT)

- LSP integration (Phase 5 of the full PRD)
- Extension marketplace
- Git panel
- Multi-window support
- Cloud sync
- Auth / billing
- Remote SSH development
- Vector embedding search
- Anything not listed above

If you finish all 4 phases and want to continue, implement LSP next:
`npm install vscode-languageclient vscode-languageserver-protocol`
Start with TypeScript server (`typescript-language-server --stdio`) and wire diagnostics to Monaco's `setModelMarkers`.

---

## WHEN YOU GET STUCK

1. Read the error message fully before googling
2. Check: is the IPC channel string exactly matching between main and renderer?
3. Check: is the preload bridge exposing the method you're calling?
4. Check: is `contextIsolation: true` and are you using `contextBridge` correctly?
5. For node-pty build errors: `npm rebuild node-pty` — it requires native compilation
6. For Monaco worker errors: these are normal in dev, they resolve in production build
7. For xterm not rendering: check the container div has an explicit pixel height (not 100% of a flex child with no parent height)

---

*End of AGENT.md — Begin building.*
