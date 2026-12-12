/**
 * Agent-supplied media descriptions — Item 2 (g).
 *
 * When the agent has LOOKED at a WhatsApp attachment and described it in its
 * own words, that description is durable recall: it is stored (a) as the
 * `caption` on the asset's `ukg_assets` row (merged over the existing row so
 * filename / hash / storage ref are never clobbered) and (b) as a
 * `media_description` memory scoped to `whatsapp#<jid>`, so the description is
 * recallable by the memory book / knowledge surface for that chat.
 *
 * This helper NEVER invents a description: it only persists text the caller
 * supplies (an agent-written description). There is deliberately no OCR /
 * vision captioning call here — no such model exists in this codebase to call
 * safely — and no automatic derivation from the agent's reply text.
 *
 * HOOK POINT (wiring intentionally left undone): no turn-path hook today
 * yields an agent-supplied media description as structured data. The place
 * to call this is where such a description first exists as a value — either
 * a future `remember_media_description` tool (agent calls it after viewing
 * media, with the description as its argument) or a capture-pass extension
 * that files a media description from the turn (see `capturePass`, Item 1
 * territory — not touched here). Until then callers use
 * `WhatsAppBridge.recordMediaDescription`, which delegates here.
 * What NOT to do: do not call this from the turn `done` handler with the
 * reply text — the reply is not a media description, and filing it as one
 * would store invented content against the asset.
 */

export interface MediaDescriptionDeps {
  ingestion?: {
    getAsset?: (assetId: string) => Record<string, unknown> | undefined
    registerAsset: (asset: {
      assetId?: string
      filename?: string
      mime?: string
      sizeBytes?: number
      contentHash?: string
      storageRef?: string
      workspace?: string
      contactId?: string
      groupId?: string
      capturedAt?: number
      extractionStatus?: string
      caption?: string
      embeddingStatus?: string
    }) => string
  } | null
  identity?: {
    addMemory?: (text: string, opts?: { scope?: string; label?: string }) => unknown
  } | null
}

export function recordMediaDescription(
  deps: MediaDescriptionDeps,
  opts: { jid: string; messageId: string; description: string; isGroup?: boolean }
): { ok: boolean; reason?: string; wroteAsset: boolean; wroteNote: boolean } {
  const description = (opts.description ?? '').trim()
  if (!description) return { ok: false, reason: 'empty description — nothing recorded', wroteAsset: false, wroteNote: false }
  const jid = (opts.jid ?? '').trim()
  const messageId = (opts.messageId ?? '').trim()
  if (!jid || !messageId) return { ok: false, reason: 'jid and messageId are required', wroteAsset: false, wroteNote: false }

  let wroteAsset = false
  const assetId = `asset:wa:${jid}:${messageId}`
  try {
    const existing = deps.ingestion?.getAsset?.(assetId)
    if (existing && deps.ingestion) {
      // Merge over the existing row: a caption-only re-register must never
      // null out the filename / hash / storage ref the fetch path stored.
      const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
      const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
      deps.ingestion.registerAsset({
        assetId,
        ...(str(existing.filename) ? { filename: str(existing.filename) } : {}),
        ...(str(existing.mime) ? { mime: str(existing.mime) } : {}),
        ...(num(existing.size_bytes) !== undefined ? { sizeBytes: num(existing.size_bytes) } : {}),
        ...(str(existing.content_hash) ? { contentHash: str(existing.content_hash) } : {}),
        ...(str(existing.storage_ref) ? { storageRef: str(existing.storage_ref) } : {}),
        workspace: 'whatsapp',
        ...(opts.isGroup ? { groupId: jid } : { contactId: jid }),
        capturedAt: Date.now(),
        extractionStatus: 'completed',
        caption: description.slice(0, 4000),
        embeddingStatus: 'pending'
      })
      wroteAsset = true
    }
    // No existing asset row: do NOT invent one with an inline storage ref —
    // a description with no file behind it is a memory-book note only (below).
  } catch (err) {
    void err
    wroteAsset = false
  }

  let wroteNote = false
  try {
    if (deps.identity?.addMemory) {
      deps.identity.addMemory(`Media ${messageId} in this chat: ${description.slice(0, 2000)}`, {
        scope: `whatsapp#${jid}`,
        label: 'media_description'
      })
      wroteNote = true
    }
  } catch (err) {
    void err
    wroteNote = false
  }

  if (!wroteAsset && !wroteNote) return { ok: false, reason: 'no ingestion or identity store available', wroteAsset, wroteNote }
  return { ok: true, wroteAsset, wroteNote }
}
