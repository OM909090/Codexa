import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ToolResult } from '../../../contracts'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'

const MAX_RESULTS = 100
const MAX_FILE_BYTES = 512 * 1024
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.venv', '.venv-kokoro', 'out', 'dist', '__pycache__'])

/**
 * Recursive search tool jailed to `root`. Matches either file names or file
 * contents against a substring query and returns a bounded list of hits.
 *
 * When `paths` (the shared PathValidator) is injected, the base root is
 * firewall-validated before the walk (so search can't be pointed at a protected
 * location), and symlinked entries are skipped during the walk so a symlink
 * inside the workspace can't leak the contents of files outside it (e.g. a
 * `link → /home/user/.ssh` planted in the tree).
 */
export function createSearchTools(getRoot: () => string, paths?: PathValidator): Tool[] {
  const searchFiles: Tool = {
    name: 'search_files',
    description:
      'Recursively search the workspace for a substring in file names and/or file contents. Returns bounded results.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 30_000,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to search for (case-insensitive).' },
        mode: {
          type: 'string',
          enum: ['content', 'name', 'both'],
          description: 'Search file contents, file names, or both. Defaults to both.'
        }
      },
      required: ['query']
    },
    async run(input, signal): Promise<ToolResult> {
      // Resolved fresh each call so search targets the currently-open project.
      let base = path.resolve(getRoot())
      // Firewall the search root (realpath + granted-root + protected blocklist).
      if (paths) {
        try {
          base = paths.validate(base)
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      }
      const query = typeof input.query === 'string' ? input.query : ''
      if (!query) return { text: 'query must be a non-empty string', isError: true }
      const mode = input.mode === 'content' || input.mode === 'name' ? input.mode : 'both'
      const needle = query.toLowerCase()
      const hits: string[] = []

      const walk = async (dir: string): Promise<void> => {
        if (hits.length >= MAX_RESULTS || signal.aborted) return
        let entries: import('node:fs').Dirent[]
        try {
          entries = await fs.readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (hits.length >= MAX_RESULTS || signal.aborted) return
          if (entry.name.startsWith('.git')) continue
          // Never follow symlinks: a link inside the workspace could dereference
          // to a protected/out-of-root location and leak its contents.
          if (entry.isSymbolicLink()) continue
          const full = path.join(dir, entry.name)
          const rel = path.relative(base, full)

          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue
            await walk(full)
            continue
          }

          if (!entry.isFile()) continue

          if ((mode === 'name' || mode === 'both') && entry.name.toLowerCase().includes(needle)) {
            hits.push(rel)
            continue
          }

          if (mode === 'name') continue

          try {
            const stat = await fs.stat(full)
            if (stat.size > MAX_FILE_BYTES) continue
            const content = await fs.readFile(full, 'utf8')
            const lines = content.split(/\r?\n/)
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i]
              if (line !== undefined && line.toLowerCase().includes(needle)) {
                hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`)
                if (hits.length >= MAX_RESULTS) break
              }
            }
          } catch {
            // skip unreadable / binary files
          }
        }
      }

      try {
        await walk(base)
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }

      if (hits.length === 0) return { text: `No matches for "${query}".` }
      const capped = hits.length >= MAX_RESULTS ? `\n… results capped at ${MAX_RESULTS}` : ''
      return { text: hits.join('\n') + capped }
    }
  }

  return [searchFiles]
}
