import { spawn } from 'node:child_process'

let execaCache: typeof import('execa').execa | null = null

/** Fallback when execa E SM import fails in bundled Electron builds. */
export async function spawnShell(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number; durationMs: number }> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      cwd,
      env: { ...process.env, FORCE_COLOR: '0', CI: '1' },
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error(`Command timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout?.on('data', (d) => { stdout += d.toString() })
    child.stderr?.on('data', (d) => { stderr += d.toString() })
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, exitCode: code ?? 1, durationMs: Date.now() - start })
    })
  })
}

export async function getExeca(): Promise<typeof import('execa').execa> {
  if (execaCache) return execaCache
  try {
    const mod = await import('execa')
    execaCache = mod.execa as typeof import('execa').execa
    return execaCache
  } catch {
    const fallback = ((cmd: string, opts?: { cwd?: string; timeout?: number }) =>
      spawnShell(String(cmd), opts?.cwd ?? process.cwd(), opts?.timeout ?? 30_000).then((r) => ({
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.exitCode,
        all: r.stdout + (r.stderr ? `\n[stderr]\n${r.stderr}` : ''),
        durationMs: r.durationMs,
      }))) as unknown as typeof import('execa').execa
    execaCache = fallback
    return execaCache
  }
}
