import { WORKSPACE_IDS, livenessVerdict, type ActivitySnapshot, type ChannelHealth, type WorkspaceId } from '@shared/types'
import type { ChannelHealthMap } from '../hooks/useChannelHealth'
import { isRealSessionId } from './deriveFleet'

/** Visual tone for a live row/chip; the component maps it to a state token. */
export type ActivityTone = 'active' | 'warn' | 'error' | 'idle'

/**
 * One live "agent is working + on what" row for a workspace session. Only
 * genuinely-live sessions (running/error) become rows — idle sessions do not,
 * so an all-idle snapshot yields no fabricated activity.
 */
export interface ActivityRow {
  /**
   * Stable React key: the REAL session id when known, else the workspace id.
   * Never a bare `ws:<workspace>` placeholder — reuses {@link isRealSessionId}
   * (the 8.3 real-id invariant) so the view never keys off a fake id.
   */
  key: string
  workspace: WorkspaceId
  /** Real backend session id, or undefined — never a placeholder. */
  sessionId?: string
  status: 'running' | 'error'
  tone: ActivityTone
  /** Status → human label ("Working" | "Error"). */
  label: string
  title: string
  /** What the session is currently doing (e.g. "Reading MessageList.tsx"). */
  activity?: string
  /** The channel driving this session, when applicable. */
  channel?: ChannelHealth['channel']
}

/** One live channel-connection-health chip (voice/telegram/whatsapp). */
export interface ChannelRow {
  channel: ChannelHealth['channel']
  status: ChannelHealth['status']
  tone: ActivityTone
  /** Status → human label. */
  label: string
  detail?: string
  /**
   * LIVENESS NOTE (probe 3 — CONNECTED vs HEALTHY). Present only when the
   * status reads `connected` but the liveness evidence does NOT prove it
   * (stale/absent heartbeat): "connection unproven — last heartbeat …" or "no
   * heartbeat yet". The label/tone stay exactly as before (preservation), so a
   * proven-healthy channel renders identically and an unproven one renders the
   * same dot PLUS a visible doubt — sticky-CONNECTED can no longer look
   * identical to proven-HEALTHY. Absent when healthy or when down (a down
   * status is already truthful and needs no note).
   */
  livenessNote?: string
}

/** Human age for a liveness timestamp ("45s ago", "12m ago", "3h ago"). */
function ageAgo(atMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - atMs) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  return `${Math.floor(m / 60)}h ago`
}

/** The complete live-activity view-model: what's working + channel health. */
export interface ActivityView {
  /** Live per-workspace activity — only running/error sessions ("what's live"). */
  rows: ActivityRow[]
  /** Live per-channel connection health, in a stable order. */
  channels: ChannelRow[]
  /** True when any workspace session is actively running. */
  working: boolean
  /** True when any known channel is not fully connected. */
  degraded: boolean
}

/** Live-session status → human label. */
const STATUS_LABEL: Record<'running' | 'error', string> = {
  running: 'Working',
  error: 'Error'
}
/** Live-session status → visual tone. */
const STATUS_TONE: Record<'running' | 'error', ActivityTone> = {
  running: 'active',
  error: 'error'
}
/** Deterministic sort priority for a row's status (running surfaces first). */
const STATUS_RANK: Record<'running' | 'error', number> = {
  running: 0,
  error: 1
}

/** Channel-health status → human label. */
const HEALTH_LABEL: Record<ChannelHealth['status'], string> = {
  connected: 'Connected',
  degraded: 'Degraded',
  disconnected: 'Disconnected',
  retrying: 'Reconnecting'
}
/** Channel-health status → visual tone. */
const HEALTH_TONE: Record<ChannelHealth['status'], ActivityTone> = {
  connected: 'active',
  degraded: 'warn',
  disconnected: 'error',
  retrying: 'warn'
}

/** Stable channel order (mirrors ChannelHealthRegistry): voice → telegram → whatsapp. */
const CHANNEL_ORDER: readonly ChannelHealth['channel'][] = ['voice', 'telegram', 'whatsapp']

/** Position of a workspace in the canonical order (for deterministic sorting). */
function workspaceRank(w: WorkspaceId): number {
  const i = WORKSPACE_IDS.indexOf(w)
  return i === -1 ? WORKSPACE_IDS.length : i
}

/**
 * Derive the live-activity view-model from the two live spine sources: the
 * per-workspace activity snapshot (`useActivitySnapshot` ← `activity:changed`)
 * and the per-channel health map (`useChannelHealth` ← `channel:health`).
 *
 * It answers exactly the §2.30 gap — "the agent is working + on what + channel
 * health" — from the live spine ALONE, and deliberately does NOT duplicate the
 * Dashboard fleet (the full session roster): here we surface ONLY sessions that
 * are live (running/error) plus the current channel connection health.
 *
 * Guarantees (headlessly tested in `activity-view.test.ts`):
 * - Real session ids only — a bare `ws:<workspace>` placeholder never leaks
 *   into a row's `sessionId` (reuses `isRealSessionId`, the 8.3 invariant);
 * - status/health map to the right label + tone;
 * - deterministic grouping/sorting (rows: running before error, then workspace
 *   order, then key; channels: fixed voice → telegram → whatsapp order);
 * - an empty / all-idle snapshot with no channel health yields an empty view
 *   (no fabricated activity).
 *
 * Pure and dependency-free (no React/DOM/IPC) so it is unit-testable headlessly.
 */
export function deriveActivity(snapshot: ActivitySnapshot[], health: ChannelHealthMap): ActivityView {
  const rows: ActivityRow[] = []
  for (const a of snapshot) {
    // "Live activity" = something is happening. Idle sessions produce no row,
    // so an all-idle (or empty) snapshot yields no fabricated activity.
    if (a.status !== 'running' && a.status !== 'error') continue
    // Only ever COPY a real id from the snapshot; a placeholder becomes "no id".
    const sessionId = isRealSessionId(a.sessionId, a.workspace) ? a.sessionId : undefined
    rows.push({
      key: sessionId ?? a.workspace,
      workspace: a.workspace,
      ...(sessionId ? { sessionId } : {}),
      status: a.status,
      tone: STATUS_TONE[a.status],
      label: STATUS_LABEL[a.status],
      title: a.title ?? 'Session',
      ...(a.activity !== undefined ? { activity: a.activity } : {}),
      ...(a.channel !== undefined ? { channel: a.channel } : {})
    })
  }
  // Deterministic order: running first, then error; then workspace order; then key.
  rows.sort((x, y) => {
    if (x.status !== y.status) return STATUS_RANK[x.status] - STATUS_RANK[y.status]
    const wr = workspaceRank(x.workspace) - workspaceRank(y.workspace)
    if (wr !== 0) return wr
    return x.key < y.key ? -1 : x.key > y.key ? 1 : 0
  })

  const channels: ChannelRow[] = []
  for (const channel of CHANNEL_ORDER) {
    const h = health[channel]
    if (!h) continue
    // A `connected` the evidence does not prove gets a visible doubt note —
    // same dot, plus the truth. Proven-healthy and down channels render
    // exactly as before (no note).
    let livenessNote: string | undefined
    if (h.status === 'connected' && livenessVerdict(h) === 'suspect') {
      const beat = h.liveness?.lastHeartbeatAt ?? 0
      const media = h.liveness?.lastMediaAt ?? 0
      const latest = Math.max(beat, media)
      livenessNote =
        latest > 0
          ? `connection unproven — last heartbeat ${ageAgo(latest, Date.now())}`
          : 'connection unproven — no heartbeat yet'
    }
    channels.push({
      channel,
      status: h.status,
      tone: HEALTH_TONE[h.status],
      label: HEALTH_LABEL[h.status],
      ...(h.detail !== undefined ? { detail: h.detail } : {}),
      ...(livenessNote !== undefined ? { livenessNote } : {})
    })
  }

  return {
    rows,
    channels,
    working: rows.some((r) => r.status === 'running'),
    degraded: channels.some((c) => c.status !== 'connected')
  }
}
