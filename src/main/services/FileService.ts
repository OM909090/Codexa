import { watch, type FSWatcher } from 'node:fs'
import { readFile, writeFile, mkdir, readdir, stat, rm, rename } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import type { FileNode, FileContent } from '@shared/ipc'
import type { PathValidator } from '../security/PathValidator'

const IGNORE = new Set([
  'node_modules', '.git', 'dist', 'dist-electron', '__pycache__',
  '.next', '.nuxt', 'target', 'build', '.cache', 'coverage', 'out',
  '.venv', 'venv', '.idea', '.vscode', '.qodo', '.claude'
])

const LANG_MAP: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript',
  '.py': 'python', '.rs': 'rust', '.go': 'go', '.java': 'java', '.c': 'c', '.cpp': 'cpp', '.h': 'c',
  '.cs': 'csharp', '.rb': 'ruby', '.php': 'php', '.html': 'html', '.css': 'css', '.scss': 'scss',
  '.json': 'json', '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'ini', '.ini': 'ini',
  '.md': 'markdown', '.mdx': 'markdown', '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
  '.sql': 'sql', '.xml': 'xml', '.svg': 'xml', '.vue': 'html', '.svelte': 'html'
}

export class FileService {
  private watchers = new Map<string, FSWatcher>()
  private watchedRoot: string | null = null
  private watchListener: ((data: { event: string; path: string }) => void) | null = null
  private rewatchTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private knownPaths = new Set<string>()

  constructor(_pathValidator?: PathValidator) { /* injected via DI */ }

  async readFile(path: string): Promise<FileContent> {
    const content = await readFile(path, 'utf-8')
    return { path, content, language: this.getLanguage(path) }
  }

  async writeFile(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content, 'utf-8')
  }

  async createFile(path: string, type: 'file' | 'directory'): Promise<void> {
    if (type === 'directory') {
      await mkdir(path, { recursive: true })
    } else {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, '', 'utf-8')
    }
  }

  async deleteFile(path: string): Promise<void> {
    await rm(path, { recursive: true })
  }

  async renameFile(oldPath: string, newPath: string): Promise<void> {
    await rename(oldPath, newPath)
  }

  async listFiles(rootPath: string, depth = 4): Promise<FileNode[]> {
    return this.buildTree(rootPath, rootPath, 0, depth)
  }

  private async buildTree(root: string, current: string, currentDepth: number, maxDepth: number): Promise<FileNode[]> {
    if (currentDepth >= maxDepth) return []
    let entries: string[]
    try {
      entries = await readdir(current)
    } catch {
      return []
    }
    const filtered = entries.filter((entry) => !IGNORE.has(entry) && !entry.startsWith('.'))
    const stats = await Promise.allSettled(
      filtered.map((entry) => stat(`${current}/${entry}`).then((s) => ({ entry, s })))
    )
    const nodes: FileNode[] = []
    for (let i = 0; i < filtered.length; i++) {
      const result = stats[i]
      if (!result || result.status !== 'fulfilled') continue
      const { entry, s } = result.value
      const fullPath = `${current}/${entry}`
      if (s.isDirectory()) {
        const children = await this.buildTree(root, fullPath, currentDepth + 1, maxDepth)
        nodes.push({ name: entry, path: fullPath, type: 'directory', children, modified: s.mtimeMs })
      } else {
        nodes.push({
          name: entry, path: fullPath, type: 'file',
          extension: extname(entry), size: s.size, modified: s.mtimeMs
        })
      }
    }
    return nodes.sort((a, b) => a.type !== b.type ? (a.type === 'directory' ? -1 : 1) : a.name.localeCompare(b.name))
  }

  getLanguage(path: string): string {
    return LANG_MAP[extname(path).toLowerCase()] ?? 'plaintext'
  }

  async watchTree(rootPath: string, onEvent: (data: { event: string; path: string }) => void): Promise<void> {
    if (this.watchedRoot && this.watchedRoot !== rootPath) {
      this.disposeWatchers()
    } else if (this.watchers.size > 0) {
      this.disposeWatchers()
    }
    this.watchedRoot = rootPath
    this.watchListener = onEvent
    this.knownPaths = await this.snapshotPaths(rootPath)
    await this.attachWatchers(rootPath)
    this.startPollingFallback()
  }

  disposeWatchers(): void {
    if (this.rewatchTimer) clearTimeout(this.rewatchTimer)
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.rewatchTimer = null
    this.pollTimer = null
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    this.watchedRoot = null
    this.watchListener = null
    this.knownPaths.clear()
  }

  private async attachWatchers(current: string): Promise<void> {
    if (this.watchers.has(current)) return
    try {
      const watcher = watch(current, (_eventType, filename) => {
        const name = filename?.toString() ?? ''
        if (name && (IGNORE.has(name) || name.startsWith('.'))) return
        const fullPath = name ? `${current}/${name}` : current
        this.watchListener?.({ event: 'change', path: fullPath })
        this.scheduleRewatch()
      })
      watcher.on('error', () => {
        this.watchers.delete(current)
      })
      this.watchers.set(current, watcher)
    } catch {
      return
    }

    let entries: string[]
    try {
      entries = await readdir(current)
    } catch {
      return
    }

    for (const entry of entries) {
      if (IGNORE.has(entry) || entry.startsWith('.')) continue
      const fullPath = `${current}/${entry}`
      try {
        const s = await stat(fullPath)
        if (s.isDirectory()) await this.attachWatchers(fullPath)
      } catch {
        continue
      }
    }
  }

  private scheduleRewatch(): void {
    if (!this.watchedRoot || !this.watchListener) return
    if (this.rewatchTimer) clearTimeout(this.rewatchTimer)
    this.rewatchTimer = setTimeout(() => {
      const root = this.watchedRoot
      if (!root || !this.watchListener) return
      void this.reattachWatchers(root)
    }, 200)
  }

  private async reattachWatchers(root: string): Promise<void> {
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    await this.attachWatchers(root)
  }

  private startPollingFallback(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = setInterval(() => {
      void this.pollForChanges()
    }, 500)
  }

  private async pollForChanges(): Promise<void> {
    const root = this.watchedRoot
    const listener = this.watchListener
    if (!root || !listener) return
    const next = await this.snapshotPaths(root)
    for (const path of next) {
      if (!this.knownPaths.has(path)) listener({ event: 'change', path })
    }
    for (const path of this.knownPaths) {
      if (!next.has(path)) listener({ event: 'change', path })
    }
    this.knownPaths = next
  }

  private async snapshotPaths(root: string): Promise<Set<string>> {
    const paths = new Set<string>()
    await this.collectPaths(root, paths)
    return paths
  }

  private async collectPaths(current: string, paths: Set<string>): Promise<void> {
    let entries: string[]
    try {
      entries = await readdir(current)
    } catch {
      return
    }

    for (const entry of entries) {
      if (IGNORE.has(entry) || entry.startsWith('.')) continue
      const fullPath = `${current}/${entry}`
      paths.add(fullPath)
      try {
        const s = await stat(fullPath)
        if (s.isDirectory()) await this.collectPaths(fullPath, paths)
      } catch {
        continue
      }
    }
  }
}
