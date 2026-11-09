/**
 * High-water cursor for the deterministic WhatsApp capture pass.
 *
 * The `wa_capture_cursor` table (migration v39) tracks the last inbound
 * message each thread has already been offered to `captureFromTurn`. That
 * makes capture idempotent across:
 *   • double-delivery of the same `done` event
 *   • process restart mid-capture (the same waId will not re-LLM)
 *
 * Ordering: WhatsApp message ids are NOT total-ordered. We treat an exact
 * `waId` match as "already captured", and otherwise advance by `lastTs`
 * (message createdAt). Boot-time replay of uncursor'd history is a separate
 * concern (P1 backfill / future) — this module only decides skip/advance for
 * the live turn path.
 */
export interface CaptureCursor {
  jid: string
  lastWaId: string | null
  lastTs: number
}

/** True when this inbound message has already been through capture. */
export function alreadyCaptured(
  cursor: CaptureCursor | null | undefined,
  waId: string | undefined,
  ts: number
): boolean {
  if (!cursor) return false
  if (waId && cursor.lastWaId && waId === cursor.lastWaId) return true
  // Older than the high-water timestamp — already past this turn.
  if (ts > 0 && cursor.lastTs > 0 && ts < cursor.lastTs) return true
  return false
}

/** Next cursor value after a capture attempt (success, skip-thin, or extract error). */
export function nextCaptureCursor(
  jid: string,
  waId: string | undefined,
  ts: number,
  prev?: CaptureCursor | null
): CaptureCursor {
  const lastTs = Math.max(ts > 0 ? ts : Date.now(), prev?.lastTs ?? 0)
  return {
    jid,
    lastWaId: waId ?? prev?.lastWaId ?? null,
    lastTs
  }
}
