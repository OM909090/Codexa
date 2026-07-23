import { createLogger } from '@shared/logger'
import type { AgentControl, OpenFile, WorkspaceId } from '@shared/types'
import type { IEventBus } from '../contracts'
import type { DocumentService } from './DocumentService'

const log = createLogger('file-viewer')

export interface FileViewerDeps {
  documents: DocumentService
  bus: IEventBus
  isFullAccess?: (ws: WorkspaceId) => boolean
}

/**
 * Reveals a workspace file in the right-side in-app viewer pane. On `open` it
 * builds the render payload (data URL / html / text) via {@link DocumentService},
 * caches it per workspace (so a late-mounting pane can seed itself), and emits
 * two signals: `agent:control {surface:'files'}` to flip the pane open, and
 * `file:open` with the payload. Mirrors how the browser surface is driven —
 * reusing the same agent:control spine + RendererFanout, no new mechanism.
 *
 * Never throws: a failed read is logged and simply doesn't open the pane, so a
 * doc tool's success is never turned into a failure by a viewer hiccup.
 */
export class FileViewer {
  private readonly latest = new Map<WorkspaceId, OpenFile>()

  constructor(private readonly deps: FileViewerDeps) {}

  async open(rel: string, workspace?: WorkspaceId): Promise<void> {
    const ws: WorkspaceId = workspace ?? 'assistant'
    try {
      const full = this.deps.isFullAccess?.(ws) ?? false
      const payload = await this.deps.documents.buildViewPayload(rel, full, ws)
      const open: OpenFile = { ...payload, workspace: ws }
      this.latest.set(ws, open)
      this.deps.bus.emit('agent:control', { surface: 'files', active: true, taskId: '', workspace: ws } as AgentControl)
      this.deps.bus.emit('file:open', open)
    } catch (err) {
      log.warn('file open for viewer failed', rel, err)
    }
  }

  /** The last file opened for a workspace (for seeding the pane on mount). */
  getOpen(workspace: WorkspaceId): OpenFile | null {
    return this.latest.get(workspace) ?? null
  }
}
