import { existsSync, readdirSync, renameSync, rmdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { createLogger } from '@shared/logger'

const log = createLogger('agent:session-dirs')

/**
 * ONE-TIME, NON-DESTRUCTIVE repair of the per-session agent folders.
 *
 * The main agent's folder used to be keyed by its MEMORY SCOPE
 * (`<ws>#ws:<ws>-<uuid>` → `<ws>-ws-<ws>-<uuid>`) while background tasks keyed
 * theirs by the SESSION ID (`ws:<ws>-<uuid>` → `ws-<ws>-<uuid>`). One session
 * therefore lived in two sibling folders, and its main agent and its helpers
 * never saw each other's `shared/` handoffs. Everything now keys by the session
 * id; this folds each legacy folder into its canonical twin.
 *
 * Rules: never overwrite (a name present on both sides is kept and the legacy
 * copy is renamed `<name>.legacy`), never throw (boot proceeds), and remove a
 * legacy folder only once it is empty.
 */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function normalizeSessionDirs(workspacesRootDir: string, workspaces: readonly string[]): number {
  let moved = 0
  for (const ws of workspaces) {
    const sessions = path.join(workspacesRootDir, ws, 'sessions')
    let names: string[] = []
    try {
      names = readdirSync(sessions)
    } catch {
      continue
    }
    const escWs = escapeRegExp(ws)
    const legacy = new RegExp(`^${escWs}-(ws-${escWs}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`, 'i')
    for (const name of names) {
      const m = legacy.exec(name)
      if (!m || !m[1]) continue
      const from = path.join(sessions, name)
      const to = path.join(sessions, m[1])
      try {
        moved += mergeInto(from, to)
        removeIfEmpty(from)
      } catch (err) {
        log.warn('could not merge legacy session folder', from, (err as Error).message)
      }
    }
  }
  if (moved > 0) log.info(`merged ${moved} legacy session folder entr(ies) into their session-id folders`)
  return moved
}

function mergeInto(from: string, to: string): number {
  if (!existsSync(to)) {
    renameSync(from, to)
    return 1
  }
  let moved = 0
  for (const entry of readdirSync(from)) {
    const src = path.join(from, entry)
    const dst = path.join(to, entry)
    if (!existsSync(dst)) {
      renameSync(src, dst)
      moved++
      continue
    }
    const srcDir = statSync(src).isDirectory()
    const dstDir = statSync(dst).isDirectory()
    if (srcDir && dstDir) {
      moved += mergeInto(src, dst)
      removeIfEmpty(src)
      continue
    }
    let alt = `${dst}.legacy`
    for (let i = 2; existsSync(alt); i++) alt = `${dst}.legacy-${i}`
    renameSync(src, alt)
    moved++
  }
  return moved
}

function removeIfEmpty(dir: string): void {
  try {
    if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir)
  } catch {
    /* not empty or already gone */
  }
}
