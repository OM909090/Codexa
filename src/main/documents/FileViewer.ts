import { createLogger } from '@shared/logger'
import { isHardIsolatedWorkspace, type AgentControl, type OpenFile, type WorkspaceId } from '@shared/types'
import { isMasterConversation } from '@shared/waMaster'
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
 * `file:open` with the payload.
 *
 * Never throws: returns true when the file was opened and false otherwise.
 */
export class FileViewer {
  private readonly latest = new Map<WorkspaceId, OpenFile>()

  constructor(private readonly deps: FileViewerDeps) {}

  async open(rel: string, workspace?: WorkspaceId, conversationId?: string, forceFull = false): Promise<boolean> {
    const ws: WorkspaceId = workspace ?? 'assistant'
    try {
      // Fail closed when ws === 'whatsapp' and conversationId is absent or not wa-master.
      const isIsolatedWaContact = ws === 'whatsapp' && !isMasterConversation(conversationId)
      const full = isIsolatedWaContact
        ? false
        : forceFull || (ws === 'whatsapp' && isMasterConversation(conversationId)) || !isHardIsolatedWorkspace(ws) || (this.deps.isFullAccess?.(ws) ?? false)
      const payload = await this.deps.documents.buildViewPayload(rel, full, ws, conversationId)
      const open: OpenFile = { ...payload, workspace: ws }
      this.latest.set(ws, open)
      this.deps.bus.emit('agent:control', { surface: 'files', active: true, taskId: '', workspace: ws } as AgentControl)
      this.deps.bus.emit('file:open', open)
      return true
    } catch (err) {
      log.warn('file open for viewer failed', rel, err)
      return false
    }
  }

  /** The last file opened for a workspace (for seeding the pane on mount). */
  getOpen(workspace: WorkspaceId): OpenFile | null {
    return this.latest.get(workspace) ?? null
  }
}
