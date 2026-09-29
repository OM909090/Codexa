import { chmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * The single source of truth for WHERE Codexa keeps its data and HOW it
 * resolves per-platform file locations, the Python interpreter, and binary
 * search paths. Every platform difference in the file layout lives here instead
 * of being re-derived inline in a dozen service constructors.
 *
 * DESIGN CONTRACT
 * ───────────────
 * 1. POSIX (Linux/macOS) IS BYTE-IDENTICAL to the pre-port layout. `dataDir()`
 *    returns exactly `~/.config/codexa`, so an existing install keeps its
 *    settings, database, logs, identity, and summaries with ZERO migration —
 *    every helper here reduces to the original inline expression on posix.
 * 2. This module is DEPENDENCY-FREE of Electron. It is imported both by the
 *    main process AND by spawned voice/worker subprocesses (which cannot import
 *    `electron`), so it relies only on `node:os`, `node:path`, `node:fs`, and
 *    `process.*`.
 * 3. Every platform fork keys off `process.platform`, with posix as the
 *    unchanged `else` branch.
 */

const IS_WINDOWS = process.platform === 'win32'

/** The PATH list separator — `;` on Windows, `:` on posix. Re-exported so no
 *  caller hardcodes ':' (which corrupts PATH on Windows). */
export const pathDelimiter = path.delimiter

/**
 * Root per-user application data directory.
 *
 *   posix → ~/.config/codexa            (UNCHANGED — byte-identical to pre-port)
 *   win32 → %APPDATA%\Codexa            (roaming per-user app data)
 *
 * On Windows a `~/.config/codexa` dotfile directory is non-idiomatic and hidden;
 * per-user application data belongs under %APPDATA% (…\AppData\Roaming). APPDATA
 * is set for every interactive Windows session; the homedir()\AppData\Roaming
 * fallback backstops the rare case it is not (e.g. a stripped service account).
 */
export function dataDir(): string {
  if (IS_WINDOWS) {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'Codexa')
  }
  return path.join(os.homedir(), '.config', 'codexa')
}

/** A named subdirectory of {@link dataDir} (e.g. `sub('skills')`). Centralizes
 *  the base so callers never re-derive the platform root. */
export function dataSubdir(...segments: string[]): string {
  return path.join(dataDir(), ...segments)
}

/** The SQLite database file (`<dataDir>/codexa.db`). */
export function dbFile(): string {
  return path.join(dataDir(), 'codexa.db')
}

/** The rolling log directory (`<dataDir>/logs`). */
export function logsDir(): string {
  return path.join(dataDir(), 'logs')
}

/** The dedicated Python voice virtualenv root (`<dataDir>/venv`). */
export function venvDir(): string {
  return path.join(dataDir(), 'venv')
}

/**
 * The venv directory that holds executables:
 *   posix → <venv>/bin
 *   win32 → <venv>\Scripts
 * (Python's `venv` module places console scripts in different folders per OS.)
 */
export function venvBinDir(root: string = venvDir()): string {
  return path.join(root, IS_WINDOWS ? 'Scripts' : 'bin')
}

/**
 * The venv Python interpreter:
 *   posix → <venv>/bin/python
 *   win32 → <venv>\Scripts\python.exe
 */
export function venvPython(root: string = venvDir()): string {
  return path.join(venvBinDir(root), IS_WINDOWS ? 'python.exe' : 'python')
}

/**
 * A venv-installed console script by name (yt-dlp, pip, …):
 *   posix → <venv>/bin/<name>
 *   win32 → <venv>\Scripts\<name>.exe
 */
export function venvBin(name: string, root: string = venvDir()): string {
  return path.join(venvBinDir(root), IS_WINDOWS ? `${name}.exe` : name)
}

/**
 * System Python interpreters to try, in order, when no venv exists:
 *   posix → ['python3', 'python']
 *   win32 → ['py', 'python']
 *
 * On Windows the `py` launcher is preferred; a bare `python` may be a Microsoft
 * Store execution-alias stub that opens the Store instead of running — so a
 * caller must still validate the interpreter by its `--version` output (a real
 * interpreter prints "Python 3.x") before trusting it.
 */
export function systemPythonCandidates(): string[] {
  return IS_WINDOWS ? ['py', 'python'] : ['python3', 'python']
}

/**
 * Directories holding binaries bundled inside the installed app
 * (electron-builder extraResources → `<resources>/bin`). Empty in dev or
 * outside Electron, where `process.resourcesPath` is undefined. Prepended to a
 * spawn's PATH so a bundled ffmpeg/yt-dlp/tesseract is found on a machine that
 * has none installed.
 */
export function bundledBinDirs(): string[] {
  const res = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  return res ? [path.join(res, 'bin')] : []
}

/**
 * Build a PATH string for spawning an external tool.
 *
 * posix — EXACTLY the pre-port behavior: the current PATH first, then the given
 *   `posixExtraDirs` (common install locations a GUI-launched app does not
 *   inherit: /usr/local/bin, Homebrew, ~/.local/bin, …), joined with ':'.
 *   Byte-identical when the caller passes its original list.
 * win32 — the bundled-binary dir(s) and the voice venv Scripts dir FIRST (so a
 *   provisioned binary always wins over any stale copy), then the current PATH,
 *   joined with ';'. The posix-only dirs are irrelevant on Windows and dropped.
 */
export function augmentedPath(posixExtraDirs: string[] = []): string {
  const current = process.env.PATH ?? ''
  if (IS_WINDOWS) {
    return [...bundledBinDirs(), venvBinDir(), current].filter(Boolean).join(pathDelimiter)
  }
  return [current, ...posixExtraDirs].filter(Boolean).join(pathDelimiter)
}

/** True where POSIX file-mode bits are meaningful (i.e. not win32). */
export const supportsPosixMode = !IS_WINDOWS

/**
 * chmod that is a NO-OP on Windows and delegates to `fs.chmodSync` on posix.
 *
 * Windows uses NTFS ACLs, not POSIX mode bits — Node's chmod there only toggles
 * the read-only flag, so a `0o600`/`0o700` call is meaningless and would only
 * produce spurious "could not restrict permissions" warnings. On posix this
 * THROWS on failure exactly like a direct `chmodSync`, so the existing
 * `try/catch` permission-warning logic at every call site runs unchanged.
 */
export function chmodIfPosix(target: string, mode: number): void {
  if (IS_WINDOWS) return
  chmodSync(target, mode)
}
