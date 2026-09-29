import { execFile } from 'node:child_process'
import { swallow } from '@shared/swallow'
import { promisify } from 'node:util'
import { normalizeRel } from './scan'

const execFileAsync = promisify(execFile)

/** Cheap non-crypto string hash (base36) for fingerprints. */
function shortHash(s: string): string {
  let h = 0
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}

/**
 * A fingerprint of the repo's current content (git HEAD + working-tree status),
 * or null when not a git repo (→ scan caching + contract namespacing disabled).
 */
export async function getFingerprint(root: string, signal: AbortSignal): Promise<string | null> {
  try {
    const { stdout: head } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root, timeout: 10_000, signal })
    const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd: root, timeout: 15_000, signal })
    return shortHash(`${head.trim()}\n${status}`)
  } catch {
    return null
  }
}

/** True when `root` is inside a git work tree (so commits are possible). */
export async function isGitWorkTree(root: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, timeout: 10_000 })
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

/** Repo-relative paths with uncommitted changes (added/modified/untracked). */
export async function gitChangedFiles(root: string, signal: AbortSignal): Promise<Set<string>> {
  const set = new Set<string>()
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], { cwd: root, timeout: 15_000, signal })
    for (const line of stdout.split('\n')) {
      // Porcelain lines are "XY <path>" (rename shows "old -> new").
      const raw = line.slice(3).trim()
      if (!raw) continue
      const p = raw.includes(' -> ') ? raw.split(' -> ').pop()!.trim() : raw
      set.add(normalizeRel(p.replace(/^"|"$/g, '')))
    }
  } catch (err) {
    // An empty set is the same answer as "nothing changed", so a git failure made
    // the swarm's edit-evidence check silently believe no files were touched —
    // which is how a no-op fixer got marked as having fixed something.
    swallow(err, 'orch.git_status_failed', {}, 'warn')
  }
  return set
}
