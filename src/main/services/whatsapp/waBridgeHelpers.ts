import type { SessionMessage, WaMasterSessionEntry } from '@shared/ipc'
import { selectContextLines, type WaContextMessage } from './waContext'

export interface ParsedMediaState {
  lastSeen?: number
  deliveredMediaIds: string[]
}

export interface ParsedPendingMedia {
  messageId: string
  kind?: string
  filename?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Parse and validate per-chat durable `media-state.json` payloads.
 * Rejects non-object JSON (arrays, primitives, null) instead of casting blindly.
 */
export function parseMediaStatePayload(raw: string): ParsedMediaState | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  const lastSeen =
    typeof parsed.lastSeen === 'number' && Number.isFinite(parsed.lastSeen) && parsed.lastSeen > 0
      ? parsed.lastSeen
      : undefined
  const deliveredMediaIds = Array.isArray(parsed.deliveredMediaIds)
    ? parsed.deliveredMediaIds.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(-100)
    : []
  return { ...(lastSeen !== undefined ? { lastSeen } : {}), deliveredMediaIds }
}

/**
 * Parse and validate `media/<id>.pending.json` arrival prefetch markers.
 */
export function parsePendingMediaPayload(raw: string): ParsedPendingMedia | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isPlainObject(parsed)) return null
  const messageId = typeof parsed.messageId === 'string' ? parsed.messageId.trim() : ''
  if (!messageId) return null
  const kind = typeof parsed.kind === 'string' && parsed.kind.trim() ? parsed.kind : undefined
  const filename = typeof parsed.filename === 'string' && parsed.filename.trim() ? parsed.filename : undefined
  return {
    messageId,
    ...(kind ? { kind } : {}),
    ...(filename ? { filename } : {})
  }
}

/**
 * Parse and validate `sessions.json` master session manifest entries.
 */
export function parseMasterManifestPayload(raw: string): WaMasterSessionEntry[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out: WaMasterSessionEntry[] = []
  for (const item of parsed) {
    if (!isPlainObject(item)) continue
    if (typeof item.id !== 'string' || !item.id || typeof item.title !== 'string') continue
    const now = Date.now()
    const createdAt = typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : now
    const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : createdAt
    const messageCount =
      typeof item.messageCount === 'number' && Number.isFinite(item.messageCount) && item.messageCount >= 0
        ? Math.floor(item.messageCount)
        : 0
    out.push({ id: item.id, title: item.title, createdAt, updatedAt, messageCount })
  }
  return out
}

const VALID_ROLES = new Set(['user', 'assistant', 'system', 'tool'])

/**
 * Parse and validate persisted master session message transcripts.
 */
export function parseMasterSessionMessagesPayload(raw: string): SessionMessage[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const valid: SessionMessage[] = []
  for (const item of parsed) {
    if (!isPlainObject(item)) continue
    if (typeof item.role !== 'string' || !VALID_ROLES.has(item.role)) continue
    if (typeof item.content !== 'string') continue
    valid.push(item as unknown as SessionMessage)
  }
  return valid
}

/**
 * Token-bounded context line selection extracted from `WhatsAppBridge` so it
 * can be unit-tested independently without non-null assertions.
 */
export function selectBudgetedContextLines(
  rows: readonly WaContextMessage[],
  opts: { currentId?: string; lastSeen?: number; seedDepth: number; maxDelta: number },
  countText: (text: string) => number,
  maxSeedTokens = 6000,
  lineTokenCap = 150
): ReturnType<typeof selectContextLines> {
  const base = selectContextLines(rows, opts)
  if (base.lines.length === 0) return base
  let used = 0
  const kept: WaContextMessage[] = []
  for (let i = base.lines.length - 1; i >= 0; i--) {
    const line = base.lines[i]
    if (!line) continue
    const cost = Math.min(lineTokenCap, Math.max(20, countText(line.content)))
    if (used + cost > maxSeedTokens) break
    kept.unshift(line)
    used += cost
  }
  return { ...base, lines: kept, omitted: base.omitted + (base.lines.length - kept.length) }
}
