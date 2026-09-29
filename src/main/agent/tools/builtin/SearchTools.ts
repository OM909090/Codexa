import { promises as fs } from 'node:fs'
import { swallow } from '@shared/swallow'
import path from 'node:path'
import { isHardIsolatedWorkspace, type WorkspaceId } from '@shared/types'
import type { ToolResult } from '../../../contracts'
import type { SandboxPolicy } from '../../../core/correlation'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'
import { perUserSubdir } from '../workspaceRoots'
import { isInsideRoot } from './FileTools'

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
export function createSearchTools(
  getRoot: (ws?: WorkspaceId) => string,
  paths?: PathValidator,
  isFullAccess?: (ws: WorkspaceId) => boolean,
  /** The calling run's sandbox (a live background task), if any. */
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
      // Resolved fresh each call, scoped to the CALLING workspace's data root
      // (or the open project for code), so search stays within that workspace.
      const ws = input.__workspace
      const wsId = typeof ws === 'string' ? (ws as WorkspaceId) : undefined
      // Plus the per-user sub-folder for a MULTI-USER workspace, matching
      // `FileTools.rootFor`. Searching the bare workspace root meant one WhatsApp
      // contact's `mode: 'content'` scan walked every other contact's folder and
      // returned their file paths and matching lines.
      const convo = typeof input.__conversationId === 'string' ? input.__conversationId : undefined
      const sub = perUserSubdir(wsId, convo)
      const sandbox = getSandbox?.()
      let base = path.resolve(sandbox ? sandbox.root : getRoot(wsId))
      if (sub && !sandbox) base = path.join(base, sub)
      // WhatsApp is HARD-ISOLATED: `isFullAccess` is unconditionally true for it,
      // which would otherwise skip the firewall below AND let the walk start from
      // the shared root. FileTools and (now) ShellTools/DocumentService apply the
      // same carve-out. A sandboxed run never has Full Access either.
      const full =
        sandbox || isHardIsolatedWorkspace(ws) ? false : typeof ws === 'string' && isFullAccess ? isFullAccess(ws as WorkspaceId) : false
      // An explicit `dir` narrows (or, for a sandboxed task, redirects) the walk. It
      // must stay inside the jail: the sandbox's readable roots for a task, the
      // workspace root otherwise (anywhere under Full Access).
      const dirArg = typeof input.dir === 'string' ? input.dir.trim() : ''
      if (dirArg) {
        const target = path.resolve(base, dirArg)
        const allowed = sandbox
          ? [...sandbox.writeRoots, ...sandbox.readRoots].some((r) => isInsideRoot(r, target))
          : full || isInsideRoot(base, target)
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
      // Firewall the search root (realpath + granted-root + protected blocklist)
      // — skipped in Full-Access mode so the walk can start from any allowed root.
      if (paths && !full) {
        try {
          base = paths.validate(base)
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true }
        }
      }
      const query = typeof input.query === 'string' ? input.query : ''
      if (!query) return { text: 'Provide `query` — a non-empty substring to search for, e.g. "createBackend".', isError: true }
      const mode = input.mode === 'content' || input.mode === 'name' ? input.mode : 'both'
      // Bounded output: default to the hard cap (correctness — never silently
      // hide matches), but let the caller request FEWER for a concise scan.
      const cap = Math.max(1, Math.min(MAX_RESULTS, typeof input.maxResults === 'number' ? input.maxResults : MAX_RESULTS))
      const needle = query.toLowerCase()
      const hits: string[] = []

      const walk = async (dir: string): Promise<void> => {
        if (hits.length >= cap || signal.aborted) return
        let entries: import('node:fs').Dirent[]
        try {
          entries = await fs.readdir(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (hits.length >= cap || signal.aborted) return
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
                if (hits.length >= cap) break
              }
            }
          } catch (err) {
            // Skipping unreadable/binary files is correct, but a search that
            // silently skipped MOST of the tree returned "no matches" with the same
            // confidence as one that really found none. Counted, so a permission
            // problem across a repo shows up as a number.
            swallow(err, 'search.file_unreadable', { rel })
          }
        }
      }

      try {
        await walk(base)
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }

      if (hits.length === 0) return { text: `No matches for "${query}". Try a shorter or different substring, or set mode:"name" to match file paths.` }
      const capped = hits.length >= cap ? `\n… results capped at ${cap} — narrow the query to see more.` : ''
      return { text: hits.join('\n') + capped }
    }
  }

  return [searchFiles]
}
