// src/agent/tools/ToolSandbox.ts
import path from 'path'
import fs from 'fs'
import os from 'os'

interface BlockedPattern {
  pattern: string
  flags: string
  reason: string
}

const BLOCKED_PATTERNS: BlockedPattern[] = [
  { pattern: '\\brm\\s+(-[a-z]*f[a-z]*\\s+)?-[a-z]*r[a-z]*\\s+[/~]', flags: 'i', reason: 'recursive delete on root/home' },
  { pattern: '\\bmkfs\\b', flags: 'i', reason: 'format filesystem' },
  { pattern: '\\bdd\\s+if=.*\\s+of=/dev/', flags: 'i', reason: 'raw disk write' },
  { pattern: '\\bchmod\\s+(-[a-zA-Z]*\\s+)?-[a-zA-Z]*R\\s+777\\s+/', flags: 'i', reason: 'chmod 777 on root' },
  { pattern: ':\\(\\)\\{[^}]*:\\|:&\\};:', flags: '', reason: 'fork bomb' },
  { pattern: 'curl[^|]*\\|\\s*(sh|bash|zsh)', flags: 'i', reason: 'curl piped to shell' },
  { pattern: 'wget[^|]*\\|\\s*(sh|bash|zsh)', flags: 'i', reason: 'wget piped to shell' },
  { pattern: '>\\s*/dev/sd[a-z]', flags: 'i', reason: 'write to block device' },
]

const CONFIRM_PATTERNS: Array<{ pattern: string; flags: string; reason: string }> = [
  { pattern: '\\bnpm\\s+publish\\b', flags: 'i', reason: 'publishes to npm' },
  { pattern: '\\bgit\\s+push\\b', flags: 'i', reason: 'pushes to remote' },
  { pattern: '\\bheroku\\b', flags: 'i', reason: 'heroku command' },
  { pattern: '\\baws\\s+', flags: 'i', reason: 'aws command' },
  { pattern: '\\bgcloud\\s+', flags: 'i', reason: 'gcloud command' },
  { pattern: '\\bterraform\\s+apply\\b', flags: 'i', reason: 'terraform apply' },
  { pattern: '\\bkubectl\\s+delete\\b', flags: 'i', reason: 'kubectl delete' },
  { pattern: '\\bdocker\\s+rm\\b', flags: 'i', reason: 'docker rm' },
  { pattern: '\\bpm2\\s+delete\\b', flags: 'i', reason: 'pm2 delete' },
]

const MAX_FILE_SIZE_DEFAULT = 512_000

function isWindows(): boolean {
  return process.platform === 'win32'
}

function normalizeForCompare(p: string): string {
  return isWindows() ? p.toLowerCase() : p
}

export interface CommandCheck {
  allowed: boolean
  reason?: string
  requiresConfirm?: boolean
}

export class ToolSandbox {
  constructor(private projectRoot: string) {}

  resolveSafe(inputPath: string): string {
    if (!inputPath || typeof inputPath !== 'string') {
      throw new Error('Invalid path')
    }
    const absolute = path.isAbsolute(inputPath)
      ? inputPath
      : path.resolve(this.projectRoot, inputPath)

    let real: string
    try {
      real = fs.realpathSync(absolute)
    } catch (e: any) {
      if (e?.code === 'ENOENT') {
        real = path.resolve(absolute)
      } else {
        throw e
      }
    }

    let projectReal: string
    try {
      projectReal = fs.realpathSync(this.projectRoot)
    } catch {
      projectReal = path.resolve(this.projectRoot)
    }

    const realNorm = normalizeForCompare(real)
    const projectNorm = normalizeForCompare(projectReal)
    const withSep = projectNorm.endsWith(path.sep) ? projectNorm : projectNorm + path.sep
    if (realNorm !== projectNorm && !realNorm.startsWith(withSep)) {
      throw new Error(
        `Path "${inputPath}" escapes project root "${this.projectRoot}". Access denied.`,
      )
    }
    return real
  }

  resolveSafeDir(inputPath: string): string {
    const safe = this.resolveSafe(inputPath)
    let stat: fs.Stats
    try {
      stat = fs.statSync(safe)
    } catch (e: any) {
      if (e?.code === 'ENOENT') {
        fs.mkdirSync(safe, { recursive: true })
        return safe
      }
      throw e
    }
    if (!stat.isDirectory()) {
      throw new Error(`Path "${inputPath}" is not a directory`)
    }
    return safe
  }

  checkCommand(command: string): CommandCheck {
    if (!command || typeof command !== 'string') {
      return { allowed: false, reason: 'Empty command' }
    }
    const normalized = command.toLowerCase().trim()

    for (const { pattern, flags, reason } of BLOCKED_PATTERNS) {
      try {
        const re = new RegExp(pattern, flags)
        if (re.test(command)) {
          return { allowed: false, reason: `Blocked: ${reason}` }
        }
        if (re.test(normalized)) {
          return { allowed: false, reason: `Blocked: ${reason}` }
        }
      } catch {
        if (normalized.includes(pattern)) {
          return { allowed: false, reason: `Blocked: ${reason}` }
        }
      }
    }

    for (const { pattern, flags, reason } of CONFIRM_PATTERNS) {
      try {
        const re = new RegExp(pattern, flags)
        if (re.test(command) || re.test(normalized)) {
          return { allowed: true, requiresConfirm: true, reason }
        }
      } catch {
        if (normalized.includes(pattern)) {
          return { allowed: true, requiresConfirm: true, reason }
        }
      }
    }

    return { allowed: true }
  }

  checkFileSize(filePath: string, maxBytes: number = MAX_FILE_SIZE_DEFAULT): void {
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch (e: any) {
      if (e?.code === 'ENOENT') return
      throw e
    }
    if (stat.size > maxBytes) {
      throw new Error(
        `File is ${Math.round(stat.size / 1024)}KB, exceeds ${maxBytes / 1024}KB limit. ` +
        `Read a specific range or search for what you need.`,
      )
    }
  }

  static getCwd(): string {
    return process.cwd()
  }

  static getHome(): string {
    return os.homedir()
  }
}
