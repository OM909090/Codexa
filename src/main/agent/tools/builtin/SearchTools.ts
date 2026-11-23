import { promises as fs } from 'node:fs'
import { swallow } from '@shared/swallow'
import path from 'node:path'
import os from 'node:os'
import { isHardIsolatedWorkspace, type WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
import type { ToolResult } from '../../../contracts'
import type { SandboxPolicy } from '../../../core/correlation'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'
import { perUserSubdir, workspacesRoot } from '../workspaceRoots'
import { isInsideRoot } from './FileTools'

const MAX_RESULTS = 100
const MAX_FILE_BYTES = 512 * 1024
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.venv', '.venv-kokoro', 'out', 'dist', '__pycache__'])

export function createSearchTools(
  getRoot: (ws?: WorkspaceId) => string,
  paths?: PathValidator,
  isFullAccess?: (ws: WorkspaceId) => boolean,
  getSandbox?: () => SandboxPolicy | undefined
): Tool[] {
  const searchFiles: Tool = {
    name: 'search_files',
    description:
      'Recursively search the workspace for a substring across file names and/or file contents — the ' +
      'codebase-search tool. WHEN: locating where something is defined or used across the project. Set ' +
      '`mode`: "name" returns matching file PATHS only (most concise), "content" returns matching LINES, ' +
      '"both" (default) does both. RETURNS: up to `maxResults` hits — a bare path for a name match and ' +
      '"path:line: <matched line>" for a content match — with a trailing "… results capped" note when ' +
      'there were more (narrow the query to see the rest). Case-insensitive; skips .git/node_modules/dist ' +
      'and never follows symlinks. Use read_file to open a hit.',
    workspaces: ['assistant', 'code', 'telegram', 'whatsapp'],
    destructive: false,
    parallelSafe: true,
    timeoutMs: 30_000,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to search for (case-insensitive), e.g. "createBackend".' },
        mode: {
          type: 'string',
          enum: ['content', 'name', 'both'],
          description: 'What to match: "content" (lines inside files), "name" (file paths only — most concise), or "both" (default).'
        },
        maxResults: {
          type: 'number',
          description: `Max hits to return (default ${MAX_RESULTS}, capped at ${MAX_RESULTS}). Lower it for a quick, concise scan.`
        },
        dir: {
          type: 'string',
          description: 'Directory to search instead of the workspace root — relative to it, or an absolute folder you may read. Optional.'
        }
      },
      required: ['query']
    },
    async run(input, signal): Promise<ToolResult> {
      const ws = input.__workspace
      const wsId = typeof ws === 'string' ? (ws as WorkspaceId) : undefined
      const convo = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
      const sub = perUserSubdir(wsId, convo)
      const sandbox = getSandbox?.()
      let base = path.resolve(sandbox ? sandbox.root : getRoot(wsId))
      if (sub && !sandbox) base = path.join(base, sub)

      const scopeKey = typeof input.__scope === 'string' ? input.__scope : ''
      const isWaMaster =
        ws === 'whatsapp' &&
        (isMasterConversation(convo) ||
          scopeKey === 'whatsapp#wa-master' ||
          scopeKey.endsWith('#wa-master') ||
          input.__ownerRelay === true)
      const full =
        sandbox || (isHardIsolatedWorkspace(ws) && !isWaMaster)
          ? false
          : isWaMaster
            ? true
            : typeof ws === 'string' && isFullAccess
              ? isFullAccess(ws as WorkspaceId)
              : false

      const dirArg = typeof input.dir === 'string' ? input.dir.trim() : ''
      if (dirArg) {
        const expandedDir =
          dirArg === '~'
            ? os.homedir()
            : dirArg.startsWith('~/') || dirArg.startsWith('~\\')
              ? path.join(os.homedir(), dirArg.slice(2))
              : dirArg
        const target = path.resolve(base, expandedDir)
        const isIsolatedWaContact = ws === 'whatsapp' && !isWaMaster
        const insideWsData = !isIsolatedWaContact && isInsideRoot(workspacesRoot(), target)
        const allowed = sandbox
          ? [...sandbox.writeRoots, ...sandbox.readRoots].some((r) => isInsideRoot(r, target))
          : full || isInsideRoot(base, target) || insideWsData
        if (!allowed) {
          return {
            text: sandbox
              ? `dir "${dirArg}" is outside the folders this task may read (${[...sandbox.writeRoots, ...sandbox.readRoots].join(', ')}).`
              : `dir "${dirArg}" escapes the workspace root. Pass a folder inside it.`,
            isError: true
          }
        }
        base = target
      }
      if (paths && !full) {
        try {
          base = paths.validate(base)
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      }
      const query = typeof input.query === 'string' ? input.query : ''
      if (!query) return { text: 'Provide `query` — a non-empty substring to search for, e.g. "createBackend".', isError: true }
      const needle = query.toLowerCase()
      const mode = input.mode === 'content' || input.mode === 'name' || input.mode === 'both' ? input.mode : 'both'
      const cap =
        typeof input.maxResults === 'number' && input.maxResults > 0
          ? Math.min(MAX_RESULTS, Math.floor(input.maxResults))
          : MAX_RESULTS
      const hits: string[] = []

      async function walk(dir: string): Promise<void> {
        if (signal.aborted || hits.length >= cap) return
        let entries: import('node:fs').Dirent[]
        try {
          entries = await fs.readdir(dir, { withFileTypes: true })
        } catch (err) {
          swallow(err, 'search.readdir_failed')
          return
        }
        for (const entry of entries) {
          if (signal.aborted || hits.length >= cap) return
          if (entry.isSymbolicLink()) continue
          const fullPath = path.join(dir, entry.name)
          const rel = path.relative(base, fullPath)

          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue
            await walk(fullPath)
            continue
          }

          if (!entry.isFile()) continue

          if (mode !== 'content' && rel.toLowerCase().includes(needle)) {
            hits.push(rel)
            if (hits.length >= cap || mode === 'name') continue
          }

          if (mode === 'name') continue

          if (paths && !full) {
            try {
              paths.validate(fullPath)
            } catch {
              continue
            }
          }

          try {
            const stat = await fs.stat(fullPath)
            if (stat.size > MAX_FILE_BYTES) continue
            const text = await fs.readFile(fullPath, 'utf8')
            if (text.includes('\0')) continue
            const lines = text.split('\n')
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i] ?? ''
              if (line.toLowerCase().includes(needle)) {
                hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`)
                if (hits.length >= cap) return
              }
            }
          } catch (err) {
            swallow(err, 'search.read_file_failed')
          }
        }
      }

      await walk(base)
      if (hits.length === 0) return { text: `No matches for "${query}"` }
      const suffix = hits.length >= cap ? `\n… results capped at ${cap}` : ''
      return { text: hits.join('\n') + suffix }
    }
  }

  return [searchFiles]
}
