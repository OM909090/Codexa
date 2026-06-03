/**
 * Layer 2: Core Engine
 * State Manager — workspace state, session history, undo/redo
 */

export interface WorkspaceState {
  openFolder: string | null
  openFiles: string[]
  activeFile: string | null
  cursorPositions: Record<string, { line: number; column: number }>
  terminalHistory: string[]
  agentEnabled: boolean
  theme: 'dark' | 'light' | 'system'
  lastActive: number
}

export interface StateSnapshot {
  id: string
  timestamp: number
  description: string
  state: WorkspaceState
}

interface Session {
  id: string
  startedAt: number
  endedAt: number | null
  messages: number
  toolsUsed: number
  filesChanged: number
  commandsRun: number
}

const UNDO_LIMIT = 50
const undoStack: StateSnapshot[] = []
let redoStack: StateSnapshot[] = []
let currentSession: Session | null = null
const sessions: Session[] = []

export function pushSnapshot(description: string, state: WorkspaceState): void {
  const snapshot: StateSnapshot = {
    id: `snap-${Date.now()}`,
    timestamp: Date.now(),
    description,
    state: structuredClone(state),
  }
  undoStack.push(snapshot)
  if (undoStack.length > UNDO_LIMIT) undoStack.shift()
  redoStack = []
}

export function undo(): StateSnapshot | null {
  if (undoStack.length === 0) return null
  const snap = undoStack.pop()!
  redoStack.push(snap)
  return undoStack[undoStack.length - 1] ?? null
}

export function redo(): StateSnapshot | null {
  if (redoStack.length === 0) return null
  const snap = redoStack.pop()!
  undoStack.push(snap)
  return snap
}

export function startSession(): Session {
  currentSession = {
    id: `session-${Date.now()}`,
    startedAt: Date.now(),
    endedAt: null,
    messages: 0,
    toolsUsed: 0,
    filesChanged: 0,
    commandsRun: 0,
  }
  return currentSession
}

export function endSession(): Session | null {
  if (currentSession) {
    currentSession.endedAt = Date.now()
    sessions.push(currentSession)
    const s = currentSession
    currentSession = null
    return s
  }
  return null
}

export function recordAgentMessage(): void {
  if (currentSession) currentSession.messages++
}
export function recordToolUse(): void {
  if (currentSession) currentSession.toolsUsed++
}
export function recordFileChange(): void {
  if (currentSession) currentSession.filesChanged++
}
export function recordCommand(): void {
  if (currentSession) currentSession.commandsRun++
}

export function getCurrentSession(): Session | null {
  return currentSession
}

export function getSessionHistory(): Session[] {
  return sessions
}

export function persistWorkspace(state: WorkspaceState): void {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('antigravity-workspace', JSON.stringify(state))
  }
}

export function loadWorkspace(): WorkspaceState | null {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem('antigravity-workspace')
    if (saved) {
      try { return JSON.parse(saved) } catch { return null }
    }
  }
  return null
}
