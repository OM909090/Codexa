import { execa } from 'execa'
import type { ToolDefinition } from '../../types'
import { safeCwd } from '@shared/path-secure'

const SECRET_PATTERNS = [
  /sk-[a-zA-Z0-9]{20,}/,                        // OpenAI API keys
  /AKIA[0-9A-Z]{16}/,                            // AWS access keys
  /xoxb-[a-zA-Z0-9-]+/,                          // Slack bot tokens
  /-----BEGIN (RSA |OPENSSH )?PRIVATE KEY-----/,  // Private keys
  /(?:password|passwd|secret)\s*[:=]\s*\S+/i,    // Passwords/secrets
  /ghp_[a-zA-Z0-9]{36}/,                         // GitHub personal tokens
  /ghs_[a-zA-Z0-9]{36}/,                         // GitHub app tokens
]

function scanForSecrets(diff: string): string[] {
  const findings: string[] = []
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@') || line.startsWith('---') || line.startsWith('+++') || line.startsWith('diff')) continue
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    const content = line.slice(1)
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(content)) {
        findings.push(pattern.source)
        break
      }
    }
  }
  return findings
}

function gitPath(projectRoot: string, p?: string): string | null {
  return safeCwd(projectRoot, p)
}

export function createGitTools(projectRoot: string): ToolDefinition[] {
  const gitStatus: ToolDefinition = {
    name: 'git_status',
    description:
      'Show git working tree status. Output: short format lines like " M file.ts\\n?? newfile.ts\\nA  staged.ts". Returns "Working tree clean" if no changes.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository path. Default: project root' }
      }
    },
    timeoutMs: 10_000,
    async execute(input) {
      const cwd = gitPath(projectRoot, input.path as string)
      if (!cwd) return { text: 'git_status: repository path is under a protected directory or outside the project root', isError: true }
      try {
        const { stdout } = await execa('git', ['status', '--short', '--branch'], { cwd, reject: false, timeout: 5_000 })
        if (!stdout.trim()) return { text: 'Working tree clean (no changes).' }
        return { text: stdout }
      } catch (e) {
        return { text: `git status failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const gitDiff: ToolDefinition = {
    name: 'git_diff',
    description:
      'Show code changes (unstaged by default, staged with staged=true). Output: unified diff format with +/- lines and file headers. Returns "No unstaged changes" or "No staged changes" if empty.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository path. Default: project root' },
        staged: { type: 'boolean', description: 'Show staged changes. Default: false' },
        filePattern: { type: 'string', description: 'Optional file path to diff' }
      }
    },
    timeoutMs: 10_000,
    async execute(input) {
      const cwd = gitPath(projectRoot, input.path as string)
      if (!cwd) return { text: 'git_diff: repository path is under a protected directory or outside the project root', isError: true }
      const staged = (input.staged as boolean) ?? false
      const args = ['diff']
      if (staged) args.push('--staged')
      if (input.filePattern) args.push('--', input.filePattern as string)
      try {
        const { stdout } = await execa('git', args, { cwd, reject: false, timeout: 5_000 })
        if (!stdout.trim()) return { text: staged ? 'No staged changes.' : 'No unstaged changes.' }
        return { text: stdout.slice(0, 8000) }
      } catch (e) {
        return { text: `git diff failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const gitLog: ToolDefinition = {
    name: 'git_log',
    description:
      'Show recent commit history. Output: one line per commit: "<hash> <author> <relative date> <message>". Example: "a1b2c3d John 2 hours ago Fix auth bug".',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Repository path. Default: project root' },
        count: { type: 'number', description: 'Number of commits. Default 10, max 50' }
      }
    },
    timeoutMs: 10_000,
    async execute(input) {
      const cwd = gitPath(projectRoot, input.path as string)
      if (!cwd) return { text: 'git_log: repository path is under a protected directory or outside the project root', isError: true }
      const count = String(Math.min((input.count as number) ?? 10, 50))
      try {
        const { stdout } = await execa(
          'git',
          ['log', '--oneline', `-${count}`, '--format=%h %an %ar %s'],
          { cwd, reject: false, timeout: 5_000 }
        )
        if (!stdout.trim()) return { text: 'No commits yet.' }
        return { text: stdout }
      } catch (e) {
        return { text: `git log failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  const gitCommit: ToolDefinition = {
    name: 'git_commit',
    description:
      'Stage all changes (git add -A) and create a commit. Output: commit confirmation with hash and summary. Use git_status first to review changes before committing.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit message' },
        path: { type: 'string', description: 'Repository path. Default: project root' }
      },
      required: ['message']
    },
    timeoutMs: 15_000,
    destructive: true, // L-7
    async execute(input) {
      const cwd = gitPath(projectRoot, input.path as string)
      if (!cwd) return { text: 'git_commit: repository path is under a protected directory or outside the project root', isError: true }
      const message = String(input.message ?? '')
      if (!message) return { text: 'Error: commit message is required', isError: true }
      try {
        await execa('git', ['add', '-A'], { cwd, reject: false, timeout: 5_000 })

        // Scan staged diff for secrets before committing
        let stagedDiff = ''
        try {
          const { stdout } = await execa('git', ['diff', '--staged'], { cwd, reject: false, timeout: 5_000 })
          stagedDiff = stdout
        } catch { /* diff failed — proceed without scan */ }
        const secrets = scanForSecrets(stagedDiff)
        if (secrets.length > 0) {
          await execa('git', ['reset', 'HEAD'], { cwd, reject: false, timeout: 5_000 })
          return {
            text: `Commit REJECTED: detected potential secrets in staged files (patterns: ${secrets.join(', ')}). Unstaged all files. Remove the secrets and try again.`,
            isError: true
          }
        }

        const { stdout, exitCode } = await execa('git', ['commit', '-m', message], {
          cwd, reject: false, timeout: 10_000
        })
        if (exitCode !== 0) return { text: `Commit failed (exit ${exitCode}): ${stdout}`, isError: true }
        return { text: `Committed:\n${stdout}` }
      } catch (e) {
        return { text: `git commit failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  return [gitStatus, gitDiff, gitLog, gitCommit]
}
