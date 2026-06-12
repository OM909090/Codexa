import path from 'path'
import { promises as fs } from 'fs'
import { IGNORED_DIRS } from './constants'

export interface TreeNode {
  name: string
  path: string
  relativePath: string
  type: 'file' | 'directory'
  size?: number
  extension?: string
  modified: number
  children?: TreeNode[]
}

export interface TreeOptions {
  maxDepth: number
  includeHidden?: boolean
  extraIgnore?: Set<string>
}

export async function buildFileTree(
  dir: string,
  rootPath: string,
  currentDepth: number,
  opts: TreeOptions,
): Promise<TreeNode[]> {
  if (currentDepth >= opts.maxDepth) return []
  let entries: import('fs').Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const ignore = new Set([...IGNORED_DIRS, ...(opts.extraIgnore ?? [])])
  const nodes: TreeNode[] = []
  for (const entry of entries) {
    if (ignore.has(entry.name)) continue
    if (!opts.includeHidden && entry.name.startsWith('.')) continue
    const fullPath = path.join(dir, entry.name)
    let stat: import('fs').Stats
    try {
      stat = await fs.stat(fullPath)
    } catch {
      continue
    }
    if (entry.isDirectory()) {
      const children = await buildFileTree(fullPath, rootPath, currentDepth + 1, opts)
      nodes.push({
        name: entry.name,
        path: fullPath,
        relativePath: path.relative(rootPath, fullPath),
        type: 'directory',
        modified: stat.mtimeMs,
        children,
      })
    } else {
      nodes.push({
        name: entry.name,
        path: fullPath,
        relativePath: path.relative(rootPath, fullPath),
        type: 'file',
        extension: path.extname(entry.name),
        size: stat.size,
        modified: stat.mtimeMs,
      })
    }
  }
  return nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

export async function buildTextTree(
  dir: string,
  depth: number,
  ctx: { projectRoot: string },
  prefix = '',
): Promise<string[]> {
  if (depth < 0) return []
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return [`${prefix}[permission denied]`]
  }
  entries = entries
    .filter((e) => !IGNORED_DIRS.has(e) && !e.startsWith('.'))
    .sort((a, b) => a.localeCompare(b))
  const lines: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    const fullPath = path.join(dir, entry)
    const isLast = i === entries.length - 1
    const connector = isLast ? '└── ' : '├── '
    let stat: import('fs').Stats
    try {
      stat = await fs.stat(fullPath)
    } catch {
      continue
    }
    if (stat.isDirectory()) {
      lines.push(`${prefix}${connector}${entry}/`)
      const subPrefix = prefix + (isLast ? '    ' : '│   ')
      lines.push(...(await buildTextTree(fullPath, depth - 1, ctx, subPrefix)))
    } else {
      const size = stat.size < 1024 ? `${stat.size}B` : `${Math.round(stat.size / 1024)}KB`
      lines.push(`${prefix}${connector}${entry} (${size})`)
    }
  }
  return lines
}
