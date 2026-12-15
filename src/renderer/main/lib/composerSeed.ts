import type { WorkspaceId } from '@shared/types'

/**
 * A previously-sent user message being loaded BACK into a workspace's Composer —
 * the "Edit" action on a user message. `text` replaces the current draft;
 * `images` are re-staged as image attachments so the message can be modified and
 * resent.
 */
export interface ComposerSeed {
  /** Target workspace composer (a composer ignores seeds for other workspaces). */
  workspace?: WorkspaceId
  text: string
  images?: string[]
  /**
   * Append `images` to the composer's CURRENT attachments instead of replacing
   * the draft (the default Edit-message reload). `text` is ignored in this
   * mode — used when the user marks up an image in the editor/viewer and sends
   * the annotated copy to the chat without losing their typed draft.
   */
  appendImages?: boolean
}

type Listener = (seed: ComposerSeed) => void

/**
 * Tiny in-renderer pub/sub that loads a sent user message back into a workspace's
 * Composer. Mirrors {@link import('./clipBus').clipBus}: the message list and the
 * composer live in different subtrees, so a transient bus is the least-invasive
 * wiring. Not persisted.
 */
class ComposerSeedBus {
  private listeners = new Set<Listener>()

  emit(seed: ComposerSeed): void {
    for (const l of this.listeners) l(seed)
  }

  on(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
}

export const composerSeed = new ComposerSeedBus()
