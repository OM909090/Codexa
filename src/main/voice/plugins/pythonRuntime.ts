import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLogger } from '@shared/logger'
import { scrubSecretEnv } from '../../security/EnvScrubber'
import { venvPython, systemPythonCandidates, augmentedPath } from '../../core/paths'

const log = createLogger('voice:python')

/**
 * Shared Python runtime discovery + environment for every TTS/STT plugin.
 *
 * The voice runtime is model-agnostic: each plugin is a persistent Python
 * worker (Kokoro / Piper / Kitten / whisper) spawned with the SAME interpreter
 * and environment. Centralizing that here means a plugin author never re-solves
 * "which python?" or "why can't it find ffmpeg?" — they just call {@link python}
 * and {@link voiceEnv}.
 */

let pythonCmd: string | null | undefined // undefined = unprobed, null = none

/**
 * Locate a usable python interpreter ONCE (cached for the session). Prefers the
 * dedicated Codexa voice venv (`~/.config/codexa/venv`, where the TTS/STT
 * packages are installed), then `$CODEXA_PYTHON`, then system python3/python.
 */
export async function python(): Promise<string | null> {
  if (pythonCmd !== undefined) return pythonCmd
  const candidates: string[] = []
  const venvPy = venvPython()
  if (existsSync(venvPy)) candidates.push(venvPy)
  if (process.env.CODEXA_PYTHON) candidates.push(process.env.CODEXA_PYTHON)
  candidates.push(...systemPythonCandidates())
  for (const cmd of candidates) {
    try {
      await exec(cmd, ['--version'], 5_000)
      pythonCmd = cmd
      log.info('using python for voice:', cmd)
      return cmd
    } catch (err) {
      log.debug('python candidate unavailable:', cmd, err)
    }
  }
  pythonCmd = null
  return null
}

/**
 * GUI-launched Electron apps inherit a thin PATH (often just /usr/bin) that
 * omits /usr/local/bin and ~/.local/bin — so user-installed ffmpeg/whisper
 * wouldn't be found. Augment PATH with the common install locations and quiet
 * the noisy HuggingFace hub telemetry/token warnings.
 */
export function voiceEnv(): NodeJS.ProcessEnv {
  const extra = ['/usr/local/bin', '/opt/homebrew/bin', join(homedir(), '.local', 'bin')]
  const merged = augmentedPath(extra)
  // Scrub secret-shaped vars (API keys, tokens, cloud credentials) from the
  // parent env before handing it to a Python worker. These workers load
  // third-party pip packages (torch, kokoro, sounddevice, faster-whisper, …) —
  // a compromised dependency would otherwise have direct access to anything
  // exported in the shell that launched the app.
  return {
    ...scrubSecretEnv(process.env),
    PATH: merged,
    HF_HUB_DISABLE_TELEMETRY: '1',
    HF_HUB_DISABLE_PROGRESS_BARS: '1',
    TOKENIZERS_PARALLELISM: 'false',
    // Cap OpenMP/BLAS thread pools so a single synth/transcribe can't grab every
    // core and peg the machine (Kokoro/torch + CTranslate2 both honor this).
    OMP_NUM_THREADS: process.env.OMP_NUM_THREADS ?? '4'
  }
}

/** Run a command and resolve stdout (rejects with the full stderr on failure). */
export function exec(cmd: string, args: string[], timeout = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024, env: voiceEnv() }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.toString().trim() || err.message))
      else resolve(String(stdout ?? ''))
    })
  })
}
