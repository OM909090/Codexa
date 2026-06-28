import { execa } from 'execa'
import { access } from 'node:fs/promises'
import type { ToolDefinition } from '../../types'
import { safeCwd, isTmpInterpreter } from '@shared/path-secure'
import { tokenizeSafeCommand } from '@shared/path-utils'

const BLOCKED_PATTERNS = [
  /rm\s+-rf\s+\/(?!\w)/,
  /rm\s+-rf\s+~/,
  /rm\s+-rf\s+\*/,
  /mkfs/,
  /dd\s+if=.*of=\/dev/,
  /:\s*\(\)\s*\{/,
  /curl.*\|\s*(bash|sh|zsh)\s*$/,
  /wget.*\|\s*(bash|sh|zsh)\s*$/,
  /chmod\s+777\s+\//,
  /shred\s+\/dev\//,
  /userdel/,
  /iptables\s+-F/,
  /systemctl\s+stop/,
  />\s*\/etc\/passwd/,
  /cryptsetup/,
  /chown\s+root:root/
]

function isSafe(cmd: string): boolean {
  return !BLOCKED_PATTERNS.some((p) => p.test(cmd))
}

export function createShellTools(projectRoot: string): ToolDefinition[] {
  const runCommand: ToolDefinition = {
    name: 'run_command',
    description:
      'Run a shell command and return stdout+stderr+exit code. Output format: "<stdout>\\n\\nSTDERR:\\n<stderr>\\n\\nExit code: <N>". Output is truncated to 8000 chars. Commands run in the project directory. Refuses shell metacharacters (use multiple calls to chain).',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute (no shell metacharacters)' },
        cwd: { type: 'string', description: 'Working directory. Default: project root' },
        timeoutMs: { type: 'number', description: 'Timeout in ms. Default 30000, max 120000' }
      },
      required: ['command']
    },
    timeoutMs: 120_000,
    destructive: true, // L-7
    async execute(input) {
      const command = String(input.command ?? '')
      if (!command) return { text: 'Error: command is required', isError: true }

      // C-2: refuse shell metacharacters outright. The agent can call
      // run_command multiple times for pipelines.
      const argv = tokenizeSafeCommand(command)
      if (!argv) {
        return {
          text: `run_command refuses shell metacharacters in command. Use a single argv per call, or chain with explicit && segments. Offending input: ${command.slice(0, 200)}`,
          isError: true
        }
      }
      if (argv.some((t: string) => t.length > 1000)) {
        return { text: 'Error: Token too long', isError: true }
      }
      if (!isSafe(command)) {
        return { text: `Command blocked by safety filter: ${command}`, isError: true }
      }

      const cwdRaw = (input.cwd as string) || projectRoot
      const cwd = safeCwd(projectRoot, cwdRaw)
      if (!cwd) {
        return { text: `Error: cwd '${cwdRaw}' resolves under a protected path or outside the project root`, isError: true }
      }
      const timeout = Math.min(Math.max(Number(input.timeoutMs) || 30_000, 1_000), 120_000)

      try {
        const [bin, ...args] = argv
        if (!bin) return { text: 'Error: command is required', isError: true }
        // C-4: refuse to execute interpreters with a target under /tmp. The
        // agent can stage a script in /tmp via write_file and execute it via
        // run_command; blocking this removes the arbitrary-code-execution
        // vector while still allowing legitimate /tmp file operations.
        const lastArg = args[args.length - 1] ?? ''
        if (isTmpInterpreter(bin) && lastArg.startsWith('/tmp/')) {
          return {
            text: `run_command refuses to execute "${bin}" with a script under /tmp. ` +
              'Move the script into the project directory or use a non-/tmp staging path.',
            isError: true
          }
        }
        // C-2: argv form, no shell:true. Safer than sh -c.
        const { stdout, stderr, exitCode } = await execa(bin, args, {
          cwd,
          timeout,
          reject: false,
          maxBuffer: 1024 * 1024,
          // Force a clear error if the binary isn't on PATH (instead of
          // execFile falling back to ENOENT silently).
          preferLocal: false
        })
        const parts: string[] = []
        if (stdout) parts.push(stdout)
        if (stderr) parts.push(`STDERR:\n${stderr}`)
        parts.push(`Exit code: ${exitCode}`)
        const out = parts.join('\n\n')
        if (out.length > 8000) return { text: out.slice(0, 8000) + '\n...(truncated)' }
        return { text: out || '(command completed with no output)' }
      } catch (e) {
        const err = e as { message?: string; stderr?: string; stdout?: string }
        const out = err.stderr || err.stdout || err.message || String(e)
        return { text: `Command failed:\n${String(out).slice(0, 4000)}`, isError: true }
      }
    }
  }

  const runTests: ToolDefinition = {
    name: 'run_tests',
    description:
      'Run the project test suite (auto-detects vitest/jest/pytest/cargo/go). Output format: "Test command: <cmd>\\nExit code: <N>\\n\\nOUTPUT:\\n<stdout>\\nAll tests passed" or "Tests failed".',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional test name filter' },
        file: { type: 'string', description: 'Optional specific test file path' }
      }
    },
    timeoutMs: 120_000,
    async execute(input) {
      const filter = input.filter as string | undefined
      const file = input.file as string | undefined

      let command = 'npm test'
      try {
        const { readFile } = await import('node:fs/promises')
        try {
          const pkg = JSON.parse(await readFile(`${projectRoot}/package.json`, 'utf-8'))
          if (pkg.scripts?.test) command = 'npm test'
          if (pkg.devDependencies?.vitest) command = 'npx vitest run'
          if (pkg.devDependencies?.jest) command = 'npx jest'
        } catch { /* not a node project */ }
        try { await access(`${projectRoot}/pytest.ini`); command = 'python -m pytest' } catch {}
        try { await access(`${projectRoot}/Cargo.toml`); command = 'cargo test' } catch {}
        try { await access(`${projectRoot}/go.mod`); command = 'go test ./...' } catch {}
      } catch { /* use default */ }

      // Build the final argv by tokenizing the base command then appending
      // any user-supplied filter/file tokens (also tokenized so we never
      // interpolate a metacharacter).
      const baseArgv = tokenizeSafeCommand(command) ?? [command]
      if (filter) {
        const t = tokenizeSafeCommand(filter)
        if (!t) return { text: 'Error: filter contains shell metacharacters', isError: true }
        baseArgv.push('--', ...t)
      }
      if (file) {
        const t = tokenizeSafeCommand(file)
        if (!t) return { text: 'Error: file contains shell metacharacters', isError: true }
        baseArgv.push(...t)
      }

      const cwd = safeCwd(projectRoot)
      if (!cwd) return { text: 'Error: projectRoot resolves under a protected path', isError: true }

      try {
        const [bin, ...args] = baseArgv
        if (!bin) return { text: 'Error: test command is empty', isError: true }
        const { stdout, stderr, exitCode } = await execa(bin, args, {
          cwd,
          timeout: 120_000,
          reject: false,
          maxBuffer: 1024 * 1024
        })
        const parts = [`Test command: ${baseArgv.join(' ')}`, `Exit code: ${exitCode}`]
        if (stdout) parts.push(`OUTPUT:\n${stdout.slice(0, 4000)}`)
        if (stderr) parts.push(`STDERR:\n${stderr.slice(0, 2000)}`)
        parts.push(exitCode === 0 ? 'All tests passed' : 'Tests failed')
        return { text: parts.join('\n\n') }
      } catch (e) {
        return { text: `Test execution failed: ${(e as Error).message}`, isError: true }
      }
    }
  }

  return [runCommand, runTests]
}
