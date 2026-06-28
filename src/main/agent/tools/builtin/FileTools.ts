import { readFile, writeFile, mkdir, readdir, stat, rm, access } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { execa } from 'execa'
import type { ToolDefinition } from '../../types'
import { formatSize } from '../../utils/truncate'
import { parsePatch, applyPatch, diffStrings } from '../../utils/apply-patch'
import { safePath } from '@shared/path-secure'
import { PROTECTED_PATHS } from '@shared/path-utils'

const MAX_READ_BYTES = 512_000
const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'dist-electron', '__pycache__',
  '.next', '.nuxt', 'target', 'build', '.cache', 'coverage', 'out',
  '.env', '.ssh', '.aws', '.gnupg', '.config'
])

/** Re-export for FileService / registerHandlers. */
export { PROTECTED_PATHS }

/** Convenience: resolve a project-relative or absolute path safely. */
function resolveSafe(projectRoot: string, p: string): string | null {
  return safePath(projectRoot, p)
}

export function createFileTools(projectRoot: string): ToolDefinition[] {
  const readFileTool: ToolDefinition = {
    name: 'read_file',
    description:
      'Read file content with line numbers. Output format: "File: <path>\\nLines: <start>-<end> of <total>\\n\\n  1 | first line\\n  2 | second line". Use startLine/endLine for large files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path, absolute or relative to project root' },
        startLine: { type: 'number', description: 'Start reading from this line (1-indexed). Default: 1' },
        endLine: { type: 'number', description: 'Stop reading at this line (inclusive). Default: end of file' }
      },
      required: ['path']
    },
    timeoutMs: 5_000,
    async execute(input) {
      const p = String(input.path ?? '')
      if (!p) return { text: 'Error: path is required', isError: true }
      const fp = resolveSafe(projectRoot, p)
      if (!fp) {
        return { text: `read_file: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      try {
        const s = await stat(fp)
        if (s.size > MAX_READ_BYTES) {
          return {
            text: `File is ${formatSize(s.size)} — exceeds ${MAX_READ_BYTES / 1024}KB limit. Use startLine/endLine to read a portion.`,
            isError: true
          }
        }
        const content = await readFile(fp, 'utf-8')
        const lines = content.split('\n')
        const start = Math.max(1, (input.startLine as number) ?? 1)
        const end = Math.min(lines.length, (input.endLine as number) ?? lines.length)
        const slice = lines.slice(start - 1, end)
        const numbered = slice.map((line, i) => `${String(start + i).padStart(4, ' ')} | ${line}`).join('\n')
        return { text: `File: ${p}\nLines: ${start}-${end} of ${lines.length}\n\n${numbered}` }
      } catch (e) {
        return { text: `Cannot read ${p}: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const writeFileTool: ToolDefinition = {
    name: 'write_file',
    description:
      'Write content to a file, creating parent dirs if needed. Overwrites existing. ' +
      'Output: "Successfully wrote <N> lines to <path> (+X -Y)". The (+X -Y) is a diff ' +
      'summary against the prior content (empty for new files). Always read a file first ' +
      'before writing to understand existing content; prefer apply_patch or edit_file for ' +
      'small changes to existing files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to write' },
        content: { type: 'string', description: 'Complete file content to write' }
      },
      required: ['path', 'content']
    },
    timeoutMs: 5_000,
    async execute(input) {
      const p = String(input.path ?? '')
      const content = String(input.content ?? '')
      if (!p) return { text: 'Error: path is required', isError: true }
      const fp = resolveSafe(projectRoot, p)
      if (!fp) {
        return { text: `write_file: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      try {
        let old = ''
        try { old = await readFile(fp, 'utf-8') } catch { /* new file */ }
        // V2: TOCTOU guard — re-validate path hasn't changed to a symlink
        const realCheck = (() => { try { return realpathSync(fp) } catch { return fp } })()
        if (realCheck !== fp) throw new Error('Path changed during operation')
        await mkdir(dirname(fp), { recursive: true })
        await writeFile(fp, content, 'utf-8')
        const lines = content.split('\n').length
        const { diff, added, removed } = diffStrings(old, content, p)
        const summary = old ? ` (+${added} -${removed})` : ''
        return {
          text: `Successfully wrote ${lines} lines to ${p}${summary}`,
          diff: { path: p, diff, added, removed }
        }
      } catch (e) {
        return { text: `Cannot write ${p}: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const applyPatchTool: ToolDefinition = {
    name: 'apply_patch',
    description:
      'Apply a unified-diff patch to an existing file. Strict mode: every context line ' +
      'must match the original exactly, or the patch is rejected. Prefer this over ' +
      'write_file for small, precise changes — fewer tokens in, fewer surprises. ' +
      'Output: "Applied patch to <path> (+X -Y)" on success. Diff format: ' +
      '"--- a/<path>\\n+++ b/<path>\\n@@ -<oldStart>,<oldCount> +<newStart>,<newCount> @@".',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to patch (absolute or relative to project root)' },
        patch: { type: 'string', description: 'Unified-diff patch (one or more hunks)' }
      },
      required: ['path', 'patch']
    },
    timeoutMs: 5_000,
    retry: { attempts: 2, backoffMs: 100 },
    async execute(input) {
      const p = String(input.path ?? '')
      const patchText = String(input.patch ?? '')
      if (!p || !patchText) return { text: 'Error: path and patch are required', isError: true }
      const fp = resolveSafe(projectRoot, p)
      if (!fp) {
        return { text: `apply_patch: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      try {
        const original = await readFile(fp, 'utf-8')
        // V2: TOCTOU guard
        const realCheck = (() => { try { return realpathSync(fp) } catch { return fp } })()
        if (realCheck !== fp) throw new Error('Path changed during operation')
        const parsed = parsePatch(patchText)
        const next = applyPatch(original, parsed)
        await writeFile(fp, next, 'utf-8')
        const { diff, added, removed } = diffStrings(original, next, p)
        return {
          text: `Applied patch to ${p} (+${added} -${removed})`,
          diff: { path: p, diff, added, removed }
        }
      } catch (e) {
        return { text: `apply_patch failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const editFileTool: ToolDefinition = {
    name: 'edit_file',
    description:
      'Find-and-replace edit. Safer than write_file for small in-place edits. ' +
      'Output: "Edited <path> at <N> occurrences (+X -Y)". Fails if `match_text` is not ' +
      'found or appears more than `expected` times (default 1). Provide enough surrounding ' +
      'context in match_text to make it unique.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path' },
        match_text: { type: 'string', description: 'Exact text to find (include enough surrounding lines to be unique)' },
        replace: { type: 'string', description: 'Replacement text' },
        expected: { type: 'number', description: 'Expected number of matches. Default 1; 0 = replace all' }
      },
      required: ['path', 'match_text', 'replace']
    },
    timeoutMs: 5_000,
    async execute(input) {
      const p = String(input.path ?? '')
      const matchText = String(input.match_text ?? '')
      const replace = String(input.replace ?? '')
      const expected = input.expected === undefined ? 1 : Number(input.expected)
      if (!p || !matchText) return { text: 'Error: path and match_text are required', isError: true }
      const fp = resolveSafe(projectRoot, p)
      if (!fp) {
        return { text: `edit_file: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      try {
        const original = await readFile(fp, 'utf-8')
        // V2: TOCTOU guard
        const realCheck = (() => { try { return realpathSync(fp) } catch { return fp } })()
        if (realCheck !== fp) throw new Error('Path changed during operation')
        const occurrences = original.split(matchText).length - 1
        if (occurrences === 0) {
          return { text: `edit_file: match_text not found in ${p}. Read the file first to see its current content.`, isError: true }
        }
        if (expected !== 0 && occurrences !== expected) {
          return { text: `edit_file: expected ${expected} match(es) in ${p} but found ${occurrences}. Tighten match_text or pass expected=${occurrences} (or 0 for replace-all).`, isError: true }
        }
        const next = expected === 0
          ? original.split(matchText).join(replace)
          : original.replace(matchText, replace)
        await writeFile(fp, next, 'utf-8')
        const { diff, added, removed } = diffStrings(original, next, p)
        const occ = expected === 0 ? occurrences : expected
        return {
          text: `Edited ${p} at ${occ} occurrence(s) (+${added} -${removed})`,
          diff: { path: p, diff, added, removed }
        }
      } catch (e) {
        return { text: `edit_file failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const getDiagnosticsTool: ToolDefinition = {
    name: 'get_diagnostics',
    description:
      'Run static analysis on a file (or whole project). Auto-detects TypeScript, ' +
      'ESLint, and Python (mypy/ruff). Output: "<tool>: <N> errors, <M> warnings" ' +
      'followed by the diagnostics list, line:col + message, max 50 entries. ' +
      'Always run after editing to catch errors before they break the build.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path or project root. Default: project root' }
      }
    },
    timeoutMs: 60_000,
    async execute(input) {
      const p = String(input.path ?? '.')
      const resolved = p === '.' || p === '' ? projectRoot : resolveSafe(projectRoot, p)
      if (!resolved) {
        return { text: `get_diagnostics: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      const target = resolved
      const isFile = !p.endsWith('/') && /\.[a-z]+$/i.test(p)
      const cwd = isFile ? dirname(target) : target

      // Try TypeScript first
      try {
        await access(`${cwd}/tsconfig.json`)
        const { stdout, exitCode } = await execa('npx', ['tsc', '--noEmit', '--pretty', 'false'], {
          cwd, timeout: 60_000, reject: false, maxBuffer: 1024 * 1024
        })
        if (stdout.trim()) {
          const lines = stdout.trim().split('\n').slice(0, 50)
          return { text: `TypeScript (tsc --noEmit):\n${lines.join('\n')}${exitCode === 0 ? '\n(exit 0 — clean)' : ''}` }
        }
        return { text: 'TypeScript (tsc --noEmit): clean (0 errors)' }
      } catch { /* not a TS project */ }

      // Try ESLint
      try {
        await access(`${cwd}/node_modules/.bin/eslint`)
        const args = isFile ? ['--no-color', '--', p] : ['--no-color', '.']
        const { stdout, exitCode } = await execa('npx', ['eslint', ...args], {
          cwd, timeout: 60_000, reject: false, maxBuffer: 1024 * 1024
        })
        const lines = (stdout || '').split('\n').slice(0, 50)
        return { text: `ESLint:\n${lines.join('\n') || 'clean'}${exitCode === 0 ? ' (exit 0)' : ''}` }
      } catch { /* no eslint */ }

      // Try Python ruff
      try {
        await access(`${cwd}/pyproject.toml`)
        const { stdout, exitCode } = await execa('ruff', ['check', isFile ? '--' : '.', isFile ? p : '.'].filter(Boolean), {
          cwd, timeout: 30_000, reject: false, maxBuffer: 1024 * 1024
        })
        return { text: `ruff:\n${stdout || 'clean'}${exitCode === 0 ? ' (exit 0)' : ''}` }
      } catch { /* no ruff */ }

      return { text: 'get_diagnostics: no supported analyzer found (looked for tsconfig.json + tsc, eslint, pyproject.toml + ruff). Install one for this project.' }
    }
  }

  const listDirectoryTool: ToolDefinition = {
    name: 'list_directory',
    description:
      'List files and subdirectories as a tree. Output format: "Directory: <path>\\n\\n├── file1.ts (12KB)\\n├── dir/\\n│  └── file2.ts (3KB)\\n└── file3.md (1KB)". Depth controls recursion (default 2, max 4).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path. Default: project root' },
        depth: { type: 'number', description: 'Max recursion depth. Default 2, max 4' }
      }
    },
    timeoutMs: 5_000,
    async execute(input) {
      const p = String(input.path ?? '.')
      const depth = Math.min((input.depth as number) ?? 2, 4)
      const dirPath = p === '.' || p === '' ? projectRoot : resolveSafe(projectRoot, p)
      if (!dirPath) {
        return { text: `list_directory: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      try {
        const tree = await buildTree(dirPath, 1, depth)
        return { text: `Directory: ${p || '(project root)'}\n\n${tree.join('\n')}` }
      } catch (e) {
        return { text: `Cannot list ${p}: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const deleteFileTool: ToolDefinition = {
    name: 'delete_file',
    description: 'Delete a file or directory (recursive). Output: "Deleted <path>". Use with caution. Rejects directories with >1000 files to prevent accidental mass deletion.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to delete' }
      },
      required: ['path']
    },
    timeoutMs: 5_000,
    destructive: true, // L-7
    async execute(input) {
      const p = String(input.path ?? '')
      if (!p) return { text: 'Error: path is required', isError: true }
      const fp = resolveSafe(projectRoot, p)
      if (!fp) {
        return { text: `delete_file: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      try {
        // V11: count files before deleting — reject if >1000 to prevent mass deletion.
        // Only glob when the target is a directory; for single-file targets, fileCount=1.
        let fileCount = 1
        try {
          const s = await stat(fp)
          if (s.isDirectory()) {
            const glob = (await import('glob')).default ?? (await import('glob'))
            fileCount = (await glob('**/*', { cwd: fp, nodir: true })).length
          }
        } catch { /* stat/glob unavailable — proceed with delete */ }
        if (fileCount > 1000) {
          return { text: `delete_file: refusing to delete ${p} — contains ${fileCount} files (limit: 1000). Narrow the target or use the terminal for manual deletion.`, isError: true }
        }
        await rm(fp, { recursive: true })
        return { text: `Deleted ${p} (${fileCount} files)` }
      } catch (e) {
        return { text: `Cannot delete ${p}: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const fileExistsTool: ToolDefinition = {
    name: 'file_exists',
    description: 'Check if a path exists. Output: "<path> exists (file, 1234B)" or "<path> does not exist".',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to check' }
      },
      required: ['path']
    },
    timeoutMs: 2_000,
    async execute(input) {
      const p = String(input.path ?? '')
      if (!p) return { text: 'Error: path is required', isError: true }
      const fp = resolveSafe(projectRoot, p)
      if (!fp) {
        return { text: `file_exists: path "${p}" is under a protected directory or outside the project root`, isError: true }
      }
      try {
        const s = await stat(fp)
        return { text: `${p} exists (${s.isDirectory() ? 'directory' : 'file'}, ${formatSize(s.size)})` }
      } catch {
        return { text: `${p} does not exist` }
      }
    }
  }

  const searchFilesTool: ToolDefinition = {
    name: 'search_files',
    description:
      'Search for text/regex across files using ripgrep. Output: "<path>:<line>: <matching text>" per result, max 100. Returns "No matches found" if nothing matches.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regex pattern to search for' },
        path: { type: 'string', description: 'Directory to search in. Default: project root' },
        filePattern: { type: 'string', description: 'Optional glob filter, e.g. "*.ts"' },
        ignoreCase: { type: 'boolean', description: 'Case insensitive. Default: false' }
      },
      required: ['query']
    },
    timeoutMs: 15_000,
    async execute(input) {
      const query = String(input.query ?? '')
      const searchPath = String(input.path ?? '.')
      const filePattern = input.filePattern as string | undefined
      const ignoreCase = (input.ignoreCase as boolean) ?? false
      if (!query) return { text: 'Error: query is required', isError: true }

      const dir = searchPath === '.' || searchPath === '' ? projectRoot : resolveSafe(projectRoot, searchPath)
      if (!dir) {
        return { text: `search_files: path "${searchPath}" is under a protected directory or outside the project root`, isError: true }
      }

      try {
        const args = ['--with-filename', '--line-number', '--no-heading']
        if (ignoreCase) args.push('--ignore-case')
        if (filePattern) args.push('--glob', filePattern)
        args.push('--max-count', '50', '--', query, dir)

        const { stdout, exitCode } = await execa('rg', args, { reject: false, timeout: 10_000 })
        if (exitCode === 1) return { text: `No matches found for "${query}"` }
        if (exitCode !== 0) return { text: `Search error (ripgrep may not be installed): ${stdout.slice(0, 200)}` }

        const lines = stdout.split('\n').slice(0, 100)
        return { text: `Search results for "${query}":\n\n${lines.join('\n')}` }
      } catch {
        return { text: `ripgrep not available. Install with: sudo apt install ripgrep`, isError: true }
      }
    }
  }

  async function buildTree(dir: string, currentDepth: number, maxDepth: number, prefix = ''): Promise<string[]> {
    if (currentDepth > maxDepth) return []
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return [`${prefix}[permission denied]`]
    }
    entries = entries.filter((e) => !IGNORE_DIRS.has(e) && !e.startsWith('.')).sort()
    const lines: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry) continue
      const fullPath = join(dir, entry)
      const isLast = i === entries.length - 1
      const connector = isLast ? '└── ' : '├── '
      let s
      try { s = await stat(fullPath) } catch { continue }
      if (s.isDirectory()) {
        lines.push(`${prefix}${connector}${entry}/`)
        const subPrefix = prefix + (isLast ? '    ' : '│   ')
        lines.push(...await buildTree(fullPath, currentDepth + 1, maxDepth, subPrefix))
      } else {
        lines.push(`${prefix}${connector}${entry} (${formatSize(s.size)})`)
      }
    }
    return lines
  }

  return [
    readFileTool,
    writeFileTool,
    applyPatchTool,
    editFileTool,
    getDiagnosticsTool,
    listDirectoryTool,
    deleteFileTool,
    fileExistsTool,
    searchFilesTool
  ]
}
