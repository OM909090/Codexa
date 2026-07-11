import type { WorkspaceId } from '@shared/types'

/**
 * A clipped region delivered from the embedded browser to a workspace composer.
 * The image is a cropped PNG data-URL; `contextText` is a human-readable
 * reference (selector / url) prepended to the prompt; `payloadJson` is the full
 * visual_clip metadata inlined for the agent.
 */
export interface ClipDelivery {
  workspace: WorkspaceId
  imageDataUrl: string
  contextText: string
  payloadJson: string
}

type Listener = (clip: ClipDelivery) => void

/**
 * Tiny in-renderer pub/sub so the embedded BrowserView can hand a freshly
 * clipped region to the Composer of the same workspace (they live in different
 * subtrees). Not persisted; purely transient UI wiring.
 */
class ClipBus {
  private listeners = new Set<Listener>()

  emit(clip: ClipDelivery): void {
    for (const l of this.listeners) l(clip)
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
}

export const clipBus = new ClipBus()
