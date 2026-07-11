import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ToolResult } from '../../../contracts'
import type { PathValidator } from '../../../security/PathValidator'
import type { Tool } from '../../types'

const MAX_READ_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file reads
const MAX_WRITE_BYTES = 10 * 1024 * 1024 // 10 MiB cap on file writes (OOM guard)
const MAX_LIST_ENTRIES = 500

/**
 * Filesystem tools jailed to the live workspace root (resolved fresh on every
 * call via `getRoot`, so opening a new project folder immediately re-targets
 * the tools). Every path argument is resolved against the root and validated to
 * stay inside it, so the model can never escape the workspace via `..` or an
 * absolute path.
 *
 * Two layers of containment:
 *   1. A lexical jail against `getRoot()` (fast, catches `..`/absolute paths).
 *   2. The shared `PathValidator` firewall (when injected): realpath-resolves
 *      the target so a SYMLINK inside the workspace can't dereference outside
 *      it, and enforces the protected-path blocklist (~/.ssh, ~/.aws, ~/.gnupg,
 *      ~/.config/codexa, …) so credential stores are never read/written even
 *      when the workspace root is the home directory.
 */
export function createFileTools(getRoot: () => string, paths?: PathValidator): Tool[] {
  /** Resolve a user-supplied path under the live workspace root, throwing if it escapes. */
  function resolveJailed(rel: unknown): string {
    if (typeof rel !== 'string' || rel.length === 0) {
      throw new Error('path must be a non-empty string')
    }
    const base = path.resolve(getRoot())
    const resolved = path.resolve(base, rel)
    const relToBase = path.relative(base, resolved)
    if (relToBase.startsWith('..') || path.isAbsolute(relToBase)) {
      throw new Error(`path escapes workspace root: ${rel}`)
    }
    // Defense-in-depth: realpath + protected-path + granted-root firewall.
    // This is what defeats symlink escapes and blocks credential stores; the
    // lexical check above is purely a fast pre-filter. Mirrors FileService.
    if (paths) return paths.validate(resolved)
    return resolved
  }

  const readFile: Tool = {
    name: 'read_file',
    description: 'Read the UTF-8 contents of a file within the workspace.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' }
      },
      required: ['path']
    },
    async run(input): Promise<ToolResult> {
      try {
        const target = resolveJailed(input.path)
        const stat = await fs.stat(target)
        if (!stat.isFile()) return { text: `Not a file: ${input.path}`, isError: true }
        if (stat.size > MAX_READ_BYTES) {
          return { text: `File too large (${stat.size} bytes, max ${MAX_READ_BYTES})`, isError: true }
        }
        const content = await fs.readFile(target, 'utf8')
        return { text: content }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  const writeFile: Tool = {
    name: 'write_file',
    description: 'Create or overwrite a file within the workspace with the given contents.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' },
        content: { type: 'string', description: 'Full UTF-8 contents to write.' }
      },
      required: ['path', 'content']
    },
    async run(input): Promise<ToolResult> {
      try {
        const target = resolveJailed(input.path)
        const content = typeof input.content === 'string' ? input.content : String(input.content ?? '')
        // Guard against OOM (huge writes) and accidental binary/corrupt writes
        // (a NUL byte means the model handed us non-text content).
        if (content.includes('\0')) {
          return { text: 'content contains a NUL byte — binary writes are not supported.', isError: true }
        }
        if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
          return { text: `content too large (max ${MAX_WRITE_BYTES} bytes).`, isError: true }
        }
        await fs.mkdir(path.dirname(target), { recursive: true })
        await fs.writeFile(target, content, 'utf8')
        return { text: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${input.path}` }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  const editFile: Tool = {
    name: 'edit_file',
    description:
      'Make a SURGICAL edit to an existing file by replacing an exact snippet. `oldText` must match ' +
      'exactly once in the file (include enough surrounding context to be unique). Prefer this over ' +
      'write_file for changing part of a file — it preserves the rest and shows a precise diff. To ' +
      'create a new file or replace it wholesale, use write_file instead.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root.' },
        oldText: { type: 'string', description: 'The exact snippet to replace (must occur exactly once).' },
        newText: { type: 'string', description: 'The replacement text.' }
      },
      required: ['path', 'oldText', 'newText']
    },
    async run(input): Promise<ToolResult> {
      try {
        const target = resolveJailed(input.path)
        const oldText = typeof input.oldText === 'string' ? input.oldText : ''
        const newText = typeof input.newText === 'string' ? input.newText : ''
        if (!oldText) return { text: 'oldText must be a non-empty snippet to replace.', isError: true }
        const stat = await fs.stat(target).catch(() => null)
        if (!stat || !stat.isFile()) return { text: `Not a file: ${input.path}`, isError: true }
        // Guard against reading a huge file entirely into memory (OOM) — mirrors
        // the read_file cap, which edit_file previously lacked.
        if (stat.size > MAX_READ_BYTES) {
          return { text: `File too large to edit (${stat.size} bytes, max ${MAX_READ_BYTES}).`, isError: true }
        }
        const content = await fs.readFile(target, 'utf8')
        const occurrences = content.split(oldText).length - 1
        if (occurrences === 0) {
          return { text: `oldText not found in ${input.path}. Read the file and copy the exact snippet (including whitespace).`, isError: true }
        }
        if (occurrences > 1) {
          return { text: `oldText matches ${occurrences} places in ${input.path}. Add surrounding context so it is unique.`, isError: true }
        }
        const updated = content.replace(oldText, newText)
        await fs.writeFile(target, updated, 'utf8')
        const added = newText ? newText.split('\n').length : 0
        const removed = oldText.split('\n').length
        return { text: `Edited ${input.path} (~+${added}/-${removed} lines).` }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  const listDir: Tool = {
    name: 'list_dir',
    description: 'List the entries of a directory within the workspace.',
    workspaces: ['assistant', 'code', 'telegram'],
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Directory path relative to the workspace root. Defaults to root.'
        }
      }
    },
    async run(input): Promise<ToolResult> {
      try {
        const rel = typeof input.path === 'string' && input.path.length > 0 ? input.path : '.'
        const target = resolveJailed(rel)
        const stat = await fs.stat(target)
        if (!stat.isDirectory()) return { text: `Not a directory: ${rel}`, isError: true }
        const entries = await fs.readdir(target, { withFileTypes: true })
        const lines = entries
          .slice(0, MAX_LIST_ENTRIES)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort()
        const suffix = entries.length > MAX_LIST_ENTRIES ? `\n… ${entries.length - MAX_LIST_ENTRIES} more` : ''
        return { text: lines.join('\n') + suffix }
      } catch (err) {
        return { text: errorMessage(err), isError: true }
      }
    }
  }

  return [readFile, writeFile, editFile, listDir]
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
