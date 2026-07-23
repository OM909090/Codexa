import type { OperationalLimits } from '@shared/settings'
import type { WorkspaceId } from '@shared/types'
import type { PathValidator } from '../../security/PathValidator'
import type { Tool } from '../types'
import { createFileTools } from './builtin/FileTools'
import { createShellTools } from './builtin/ShellTools'
import { createSearchTools } from './builtin/SearchTools'

export { ToolRegistry } from './ToolRegistry'
export { createFileTools } from './builtin/FileTools'
export { createShellTools } from './builtin/ShellTools'
export { createSearchTools } from './builtin/SearchTools'

/**
 * Construct the full set of builtin tools bound to a live workspace-root getter:
 * file IO, shell execution, and recursive search. Passing `getRoot` (instead of
 * a fixed path) lets the tools re-target when the user opens a new project.
 * `getLimits` supplies the live, configurable run_command timeout/output caps.
 *
 * `paths` is the shared PathValidator firewall (realpath + granted-root +
 * protected-path blocklist). When provided, the file/search tools route every
 * resolved path through it — this is what stops a symlink inside the workspace
 * from escaping, and stops reads of credential stores (~/.ssh, ~/.aws, …) even
 * though the default workspace root is the home directory. Optional so unit
 * tests can construct the tools without the full security wiring.
 */
/**
 * `isFullAccess(workspace)` — when true, the file/shell/search tools lift the
 * workspace jail (and the shell credential deny-scan) for that workspace, so the
 * agent can reach anywhere the owner explicitly allowed via the composer's
 * Full-Access toggle. Optional so unit tests keep the jailed default.
 */
export function createBuiltinTools(
  getRoot: (ws?: WorkspaceId) => string,
  getLimits: () => OperationalLimits,
  paths?: PathValidator,
  isFullAccess?: (ws: WorkspaceId) => boolean
): Tool[] {
  return [
    ...createFileTools(getRoot, paths, isFullAccess),
    ...createShellTools(getRoot, getLimits, isFullAccess),
    ...createSearchTools(getRoot, paths, isFullAccess)
  ]
}
