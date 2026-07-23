import type { WorkspaceId, WhiteboardDrawSpec } from '@shared/types'

/**
 * Per-workspace buffer of pending agent draw specs (produced by the
 * `whiteboard_draw` tool). The whiteboard canvas is lazy-loaded and usually
 * mounts AFTER the tool fires its poke, so specs are held here and drained by
 * the canvas on mount — and on every subsequent live poke — via the
 * `whiteboard:pull-draw` IPC. That makes agent drawing mount-race safe: nothing
 * is lost if the board wasn't open yet. Bounded per workspace so a channel whose
 * canvas is never opened can't grow this without limit.
 */
const MAX_PER_WORKSPACE = 50

export class WhiteboardDrawBuffer {
  private readonly pending = new Map<WorkspaceId, WhiteboardDrawSpec[]>()

  /** Queue a spec for a workspace (oldest dropped once past the cap). */
  push(ws: WorkspaceId, spec: WhiteboardDrawSpec): void {
    const list = this.pending.get(ws) ?? []
    list.push(spec)
    if (list.length > MAX_PER_WORKSPACE) list.splice(0, list.length - MAX_PER_WORKSPACE)
    this.pending.set(ws, list)
  }

  /** Return + clear every pending spec for a workspace (atomic drain, so two
   *  concurrent pulls never apply the same spec twice). */
  drain(ws: WorkspaceId): WhiteboardDrawSpec[] {
    const list = this.pending.get(ws)
    if (!list || list.length === 0) return []
    this.pending.delete(ws)
    return list
  }
}
