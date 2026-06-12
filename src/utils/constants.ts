import path from 'path'
import fs from 'fs'
import os from 'os'

export const DATA_ROOT = path.join(os.homedir(), '.codexa')

export const IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules', '.git', '.next', 'dist', 'dist-electron',
  '__pycache__', '.DS_Store', '.venv', 'venv', 'target', 'build',
  '.idea', '.vscode', 'coverage', '.nyc_output', '.cache', '.nuxt',
])

export const AGENT_DATA_DIR = path.join(DATA_ROOT, 'agent-data')
export const SESSIONS_DATA_DIR = path.join(DATA_ROOT, 'sessions')
export const LLM_DATA_DIR = path.join(DATA_ROOT, 'llm')

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}
