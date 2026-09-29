/**
 * Window-ROLE authorization for privileged IPC.
 *
 * `assertTrustedIpcSender` answers "is this frame one of our own renderer entry
 * points?". It does NOT answer "is this window allowed to call THIS channel?" —
 * and those are different questions. Both app windows load the same privileged
 * preload, so before this module the 220×420 always-on-top island pill could
 * invoke the entire main-process API: `file:write`, `terminal:create`,
 * `permissions:set`, `project:open`. The island's renderer genuinely uses eight
 * channels. The other ~150 were reachable capability with no caller.
 *
 * Role is resolved from the Container-registered BrowserWindow IDENTITY (the
 * exact `webContents` object of the window the composition root registered), not
 * from a URL. A URL is a property of the loaded document and can change under
 * navigation; window identity is assigned by us at creation time and cannot be
 * spoofed by page content.
 *
 * Pure by design (no `electron` import, structural window type) so the policy is
 * unit-testable without an Electron process.
 */
import { IPC } from '@shared/ipc'

/** The two windows this app registers. Anything else is auxiliary. */
export type IpcWindowRole = 'main' | 'island'

/** Structural shape of the parts of a BrowserWindow this policy reads. */
export interface RoleWindowLike {
  readonly webContents: object
  isDestroyed(): boolean
}

/** The Container-registered window identities, resolved at invoke time. */
export interface RegisteredWindows {
  main: RoleWindowLike | null
  island: RoleWindowLike | null
}

/**
 * The COMPLETE invoke surface the island renderer actually uses.
 *
 * Derived from `src/renderer/island/IslandView.tsx` — the island logs, reads
 * settings (theme/voice config), drives its own window (restore/close), and runs
 * the hands-free voice loop. Nothing else. Adding a channel here is a deliberate
 * capability grant, and `ipc-window-security.test.ts` pins the set so a channel
 * cannot drift in unnoticed.
 */
export const ISLAND_INVOKE_CHANNELS: ReadonlySet<string> = new Set<string>([
  IPC.logClient,
  IPC.settingsGet,
  IPC.windowControl,
  IPC.voiceControl,
  IPC.voiceAudio,
  IPC.voiceAudioInterim,
  IPC.voicePlaybackIdle,
  // The mic VAD's "owner started / stopped talking" signal. The live voice
  // engine needs it FROM THE ISLAND above all — that is where hands-free runs —
  // to hold a reply while the owner is still speaking and to cut its own voice
  // the moment they talk over it. Payload is two literals and two booleans,
  // validated in the handler; it can only affect turn-taking.
  IPC.voiceActivity
])

/**
 * Which registered window does this sender belong to?
 *
 * Identity comparison against the live `webContents` object. Returns null for an
 * unregistered sender AND for a registered-but-destroyed window: a destroyed
 * window's identity must not keep authorizing calls, and a `webContents` object
 * can outlive its window.
 */
export function resolveIpcWindowRole(
  sender: object,
  windows: RegisteredWindows
): IpcWindowRole | null {
  if (!sender) return null
  const { main, island } = windows
  if (main && !main.isDestroyed() && main.webContents === sender) return 'main'
  if (island && !island.isDestroyed() && island.webContents === sender) return 'island'
  return null
}

/**
 * Throw unless the sending window is allowed to invoke `channel`.
 *
 *   - main window   → the full API (it hosts every view).
 *   - island window → exactly {@link ISLAND_INVOKE_CHANNELS}.
 *   - anything else → denied. That deliberately includes the offscreen PDF render
 *     window and any future auxiliary BrowserWindow: an auxiliary window that
 *     needs a channel must be registered and given an explicit role, never
 *     admitted by default.
 *
 * Returns the resolved role so the caller can log/attribute the invoke.
 */
export function assertIpcWindowAuthorized(
  sender: object,
  channel: string,
  windows: RegisteredWindows
): IpcWindowRole {
  const role = resolveIpcWindowRole(sender, windows)
  if (role === null) {
    throw new Error(
      `IPC denied on "${channel}": the calling window is not a registered app window`
    )
  }
  if (role === 'island' && !ISLAND_INVOKE_CHANNELS.has(channel)) {
    throw new Error(`IPC denied on "${channel}": the island window may not invoke this channel`)
  }
  return role
}
