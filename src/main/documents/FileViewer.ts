import { createLogger } from '@shared/logger'
import { isHardIsolatedWorkspace, type OpenFile, type WorkspaceId } from '@shared/types'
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
/** Maximum total bytes retained across all cached workspace viewer payloads. */
export const MAX_VIEWER_CACHE_BYTES = 20 * 1024 * 1024
/** Maximum workspace payloads retained in memory at once. */
export const MAX_VIEWER_CACHE_ENTRIES = 8

interface CachedOpenFile {
  file: OpenFile
  bytes: number
}

function estimatePayloadBytes(open: OpenFile): number {
  let total = 0
  if (typeof open.dataUrl === 'string') total += open.dataUrl.length
  if (typeof open.html === 'string') total += open.html.length * 2
  if (typeof open.text === 'string') total += open.text.length * 2
  return Math.max(256, total)
}

export class FileViewer {
  private readonly latest = new Map<WorkspaceId, CachedOpenFile>()
  private totalBytes = 0
  private readonly maxBytes: number
  private readonly maxEntries: number

  constructor(
    private readonly deps: FileViewerDeps,
    opts?: { maxBytes?: number; maxEntries?: number }
  ) {
    this.maxBytes = Math.max(1024, opts?.maxBytes ?? MAX_VIEWER_CACHE_BYTES)
    this.maxEntries = Math.max(1, opts?.maxEntries ?? MAX_VIEWER_CACHE_ENTRIES)
  }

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
      this.cachePut(ws, open)
      this.deps.bus.emit('agent:control', { surface: 'files', active: true, taskId: '', workspace: ws })
      this.deps.bus.emit('file:open', open)
      return true
    } catch (err) {
      log.warn('file open for viewer failed', rel, err)
      return false
    }
  }

  /** The last file opened for a workspace (for seeding the pane on mount). */
  getOpen(workspace: WorkspaceId): OpenFile | null {
    const hit = this.latest.get(workspace)
    if (!hit) return null
    // Refresh LRU recency.
    this.latest.delete(workspace)
    this.latest.set(workspace, hit)
    return hit.file
  }

  /** Current estimated byte usage of cached viewer payloads. */
  cachedBytes(): number {
    return this.totalBytes
  }

  private cachePut(ws: WorkspaceId, open: OpenFile): void {
    const prev = this.latest.get(ws)
    if (prev) {
      this.totalBytes -= prev.bytes
      this.latest.delete(ws)
    }
    const bytes = estimatePayloadBytes(open)
    if (bytes > this.maxBytes) {
      // Oversized payload is still delivered via event bus, without pinning RAM.
      return
    }
    this.latest.set(ws, { file: open, bytes })
    this.totalBytes += bytes
    while (this.latest.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.latest.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.latest.get(oldestKey)
      this.latest.delete(oldestKey)
      if (oldest) this.totalBytes -= oldest.bytes
    }
  }
}
