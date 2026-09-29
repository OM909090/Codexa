import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createLogger } from '@shared/logger'
import { augmentedPath, venvPython, venvBin } from '../../core/paths'
import type { Requirement, RequirementDetector } from './types'

const log = createLogger('requirements:detect')
const execFileP = promisify(execFile)

const IS_WINDOWS = process.platform === 'win32'
const PROBE_TIMEOUT_MS = 5_000
/** `docker info` can be slow when the daemon is cold — give it more room. */
const RUNTIME_PROBE_TIMEOUT_MS = 8_000

/**
 * PATH augmented the same way the rest of the app augments it, so a GUI-launched
 * process (thin PATH) still finds user-installed tools. On Windows this prepends
 * the bundled-binary and venv Scripts dirs (see paths.augmentedPath).
 */
function probeEnv(): NodeJS.ProcessEnv {
  const posixExtras = [
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    '/snap/bin',
    join(homedir(), '.local', 'bin')
  ]
  return { ...process.env, PATH: augmentedPath(posixExtras) }
}

/** Resolve an executable on PATH: `where` on Windows, `which` on posix. */
async function findBinary(candidates: string[]): Promise<string | undefined> {
  const locator = IS_WINDOWS ? 'where' : 'which'
  for (const name of candidates) {
    try {
      const { stdout } = await execFileP(locator, [name], {
        timeout: PROBE_TIMEOUT_MS,
        env: probeEnv()
      })
      // `where` can list several matches (one per line); take the first.
      const first = String(stdout)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean)
      if (first) return first
    } catch (err) {
      // Not found via the locator — the expected "missing" path. Kept at debug
      // so a routine miss stays traceable without logging noise.
      log.debug(`${locator} did not resolve ${name}`, err)
    }
  }
  return undefined
}

/**
 * True when a container engine is actually USABLE (daemon reachable), not merely
 * installed. `info` is used deliberately instead of `--version`, which succeeds
 * even when the Docker/Podman daemon is stopped.
 */
async function containerRuntimeUp(engines: string[]): Promise<string | undefined> {
  for (const engine of engines) {
    try {
      await execFileP(engine, ['info'], { timeout: RUNTIME_PROBE_TIMEOUT_MS, env: probeEnv() })
      return engine
    } catch (err) {
      // Engine missing or its daemon is down — try the next engine.
      log.debug(`container runtime ${engine} not usable`, err)
    }
  }
  return undefined
}

/**
 * The real detector. Injected into {@link RequirementsService} by default and
 * replaced by a fake in tests, so the aggregation logic is exercised without
 * ever spawning a process.
 */
export const defaultDetector: RequirementDetector = async (req: Requirement) => {
  switch (req.kind) {
    case 'binary': {
      const resolved = await findBinary(req.probes)
      return resolved ? { present: true, resolved } : { present: false }
    }
    case 'containerRuntime': {
      const resolved = await containerRuntimeUp(req.probes)
      return resolved ? { present: true, resolved } : { present: false }
    }
    case 'venvPython': {
      const p = venvPython()
      return existsSync(p) ? { present: true, resolved: p } : { present: false }
    }
    case 'venvBin': {
      const p = venvBin(req.probes[0] ?? '')
      return existsSync(p) ? { present: true, resolved: p } : { present: false }
    }
    case 'file': {
      const p = req.probes[0] ?? ''
      return p && existsSync(p) ? { present: true, resolved: p } : { present: false }
    }
    default:
      return { present: false }
  }
}
