/**
 * Workspace-selector validation for the IPC layer.
 *
 * The IPC controller used to coerce an untrusted workspace value with
 *
 *     const ws = (v: unknown): WorkspaceId => (isWorkspaceId(v) ? v : 'assistant')
 *
 * which is FAIL-OPEN in the worst possible direction: `assistant` is the owner's
 * most privileged surface. A renderer that sent `'whatsap'` (a typo), `{}` (a
 * shape bug) or `undefined` (a race on mount) did not get an error — it got the
 * owner's memory scope, the owner's filesystem root, the owner's tool policy and
 * the owner's transcript. Thirteen handlers took a caller-supplied workspace
 * through that helper, including `chat:send-ws`, `workspace:switch`,
 * `session:new`, `session:restore-workspace` and every whiteboard write.
 *
 * The workspace argument is a CAPABILITY SELECTOR, so the only correct answer to
 * an unrecognized value is to refuse. This module holds the two coercions and the
 * declared policy of which channels use which, so "permissive here" is a
 * reviewable decision rather than an accident.
 */
import { IPC } from '@shared/ipc'
import { isWorkspaceId, type WorkspaceId } from '@shared/types'

/**
 * Channels whose handler receives an EXPLICIT, caller-chosen workspace and
 * therefore must validate it strictly.
 *
 * Every entry corresponds to a renderer call that already knows its own scope —
 * the view passes the workspace it is rendering. There is no legitimate call that
 * omits it, so a missing/unknown value is a bug or an attack, never a default.
 *
 * Pinned by `ipc-workspace-scope.test.ts`: adding a workspace-scoped channel
 * without adding it here fails the completeness test.
 */
export const WORKSPACE_SCOPED_CHANNELS: ReadonlySet<string> = new Set<string>([
  IPC.whiteboardSave,
  IPC.whiteboardLoadDoc,
  IPC.whiteboardSaveDoc,
  IPC.whiteboardPullDraw,
  IPC.artifactExport,
  IPC.chatSendToWorkspace,
  IPC.chatCancelWorkspace,
  IPC.chatRevertTo,
  IPC.workspaceSwitch,
  IPC.sessionNew,
  IPC.sessionRestoreWorkspace,
  IPC.compactionReport,
  IPC.fileGetOpen,
  IPC.permissionsSet,
  IPC.workspaceFilesList,
  IPC.workspaceOpenFile
])

/**
 * Channels where a permissive workspace value is genuinely correct.
 *
 * DELIBERATELY EMPTY. Every remaining workspace-bearing channel takes an
 * OPTIONAL FILTER rather than a scope (`episodes:list`, `generation:list`): those
 * mean "all workspaces" when omitted, which {@link optionalWorkspaceFilter}
 * expresses as `undefined` — not as a silent default to `assistant`. The set is
 * kept as an explicit extension point: a future handler that truly has no scope
 * must be listed here, with a comment saying why, instead of quietly reaching for
 * a fail-open coercion again.
 */
export const UNSCOPED_WORKSPACE_CHANNELS: ReadonlySet<string> = new Set<string>()

/**
 * Coerce a caller-supplied workspace, THROWING on anything unrecognized.
 *
 * The channel name is included in the message so a denial is attributable in the
 * renderer's rejected invoke and in the correlated main-process log line.
 */
export function strictWorkspace(value: unknown, channel: string): WorkspaceId {
  if (isWorkspaceId(value)) return value
  // Stringify defensively: `String({})` is fine, but a Symbol or a hostile
  // `toString` must not throw from inside the guard itself.
  let shown: string
  try {
    shown = typeof value === 'string' ? value : Object.prototype.toString.call(value)
  } catch (err) {
    // A hostile `toString`/Symbol must not throw from inside the guard itself.
    void err
    shown = '<unprintable>'
  }
  throw new Error(`${channel}: "${shown}" is not a known workspace`)
}

/**
 * Coerce an OPTIONAL workspace filter: a known id passes through, anything else
 * becomes `undefined` (meaning "no filter"), never a default scope.
 *
 * This is the only permissive path that remains, and it is safe precisely because
 * `undefined` widens the RESULT SET of a read rather than selecting a privileged
 * scope. Used by the episodic-memory and generation-snapshot listings.
 */
export function optionalWorkspaceFilter(value: unknown): WorkspaceId | undefined {
  return isWorkspaceId(value) ? value : undefined
}
