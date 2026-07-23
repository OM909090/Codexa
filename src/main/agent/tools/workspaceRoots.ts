import { join } from 'node:path'
import { WORKSPACE_IDS, type WorkspaceId } from '@shared/types'

/**
 * Per-workspace data-root resolution.
 *
 * Each workspace (assistant/code/telegram/whatsapp) gets its OWN dedicated
 * folder so agents working in different workspaces create/store/retrieve files
 * in isolated spaces that never collide. The roots live under
 * `~/.codexa/workspaces/<workspace>` — deliberately NOT under `~/.config/codexa`
 * (which the PathValidator blocks as a credential store) — and each is granted
 * to the PathValidator so the jailed file tools may operate inside it.
 *
 * The CODE workspace is special: when the user has explicitly opened a project
 * folder (so the shared project root differs from the home default), code-scoped
 * (and unscoped) tools operate on THAT project — its whole purpose. Every other
 * workspace, and code before a project is opened, uses its dedicated folder.
 */

/** Absolute per-workspace data-root directory for every workspace id. */
export function workspaceRootDirs(home: string): Record<WorkspaceId, string> {
  const base = join(home, '.codexa', 'workspaces')
  const out = {} as Record<WorkspaceId, string>
  for (const w of WORKSPACE_IDS) out[w] = join(base, w)
  return out
}

/**
 * Resolve the working directory a builtin tool should use for a call.
 *
 * @param ws              the calling workspace (from the injected `__workspace`), or undefined
 * @param projectRootPath the live shared project root (re-pointed on project:open)
 * @param homeDefault     the default project root (home dir) — equality means "no project open"
 * @param dirs            the per-workspace data dirs (from {@link workspaceRootDirs})
 */
export function resolveWorkspaceRoot(
  ws: WorkspaceId | undefined,
  projectRootPath: string,
  homeDefault: string,
  dirs: Record<WorkspaceId, string>
): string {
  // Code (or an unscoped call) follows the explicitly-opened project when present.
  if ((ws === 'code' || ws === undefined) && projectRootPath !== homeDefault) return projectRootPath
  // Otherwise each workspace uses its own dedicated data folder.
  return dirs[ws ?? 'assistant'] ?? projectRootPath
}
