/**
 * Passive observability collector for ONE WhatsApp turn (the `whatsappProbe`
 * surface).
 *
 * WHY THIS EXISTS
 * The WhatsApp agent acts on a THIRD-PARTY's words with no human in the loop.
 * "Which API/tool calls does it actually make?" was answerable only by reading
 * logs after the fact. This module is the record the OWNER sees: every tool
 * call, its latency, whether it errored, how big its result is and whether
 * images came back with it, plus the local token estimate of the context that
 * carried them.
 *
 * THE HARD RULES
 *   • It is OBSERVATION ONLY. It never calls a tool, never approves one, never
 *     mutates the request. It cannot change what the agent does.
 *   • It holds NO message bodies, NO tool arguments, NO result text. Only
 *     counters, durations, outcomes and coarse classes. A result is measured
 *     for LENGTH, never logged; an argument is never even read.
 *   • One bounded ring per recent turn; everything older is dropped. The data
 *     is in-memory — a restart resets it, which is the correct failure mode for
 *     an audit of live behaviour, not a compliance archive.
 *
 * Pure module (no Electron, no fs) so the trace shape can be unit-tested
 * without booting the bridge.
 */
import type { WhatsAppTurnProbe, WhatsAppTurnProbeTool } from '@shared/ipc'

/** How many recent turns a conversation keeps. */
export const MAX_TRACKED_TURNS_PER_JID = 4
/** How many recent conversations are retained at once (one probe per jid). */
export const MAX_TRACKED_JIDS = 64
const MAX_TOOLS_PER_TURN = 64
/** How many bytes of a result are reported back as "resultChars" is unbounded — cap chars reported. */
export const MAX_RESULT_CHARS_REPORTED = 10_000_000

/** The gate context a turn ran under (owner-filled at turn start). */
export interface TurnGateContext {
  autonomy: 'prompt' | 'owner' | 'deny'
  noHumanInTheLoop: boolean
  allowlisted: boolean
  externalSurface: boolean
  origin: 'contact' | 'owner' | 'owner-instruction' | 'relay'
  kind: 'dm' | 'group'
}

/** Per-turn internal record (heavier than the wire DTO). */
export interface TurnProbeRecord {
  jid: string
  /** Empty when a gate ended the turn before any agent ran. */
  taskId: string
  kind: 'dm' | 'group'
  origin: TurnGateContext['origin']
  startedAt: number
  /** Set when a gate ended the turn before an agent ran. */
  skipped?: string
  /** The chat the turn belonged to ended mid-flight (watchdog / cancel). */
  terminal?: 'done' | 'error' | 'watchdog' | 'skipped'
  terminalAt?: number
  delivered?: boolean
  provider?: {
    lastInputTokens?: number
    lastOutputTokens?: number
    cachedTokens?: number
    requests?: number
  }
  tools: WhatsAppTurnProbeTool[]
  /** request-count estimate per tool call (set when a tool is in flight). */
  pending: Map<string, { name: string; at: number; viaMcp: boolean }>
  gate: TurnGateContext
  context?: WhatsAppTurnProbe['context']
}

const now = (): number => Date.now()

/** Create a fresh record for one turn. */
export function beginTurnProbe(jid: string, taskId: string, gate: TurnGateContext): TurnProbeRecord {
  return {
    jid,
    taskId,
    kind: gate.kind,
    origin: gate.origin,
    startedAt: now(),
    tools: [],
    pending: new Map(),
    gate
  }
}

/** A gate ended the turn before any agent ran (rate cap / allowlist / …). */
export function markProbeSkipped(rec: TurnProbeRecord, reason: string): void {
  rec.skipped = reason.slice(0, 64)
  rec.terminal = 'skipped'
  rec.terminalAt = now()
}

/** The turn ended (done / error / watchdog). */
export function markProbeTerminal(rec: TurnProbeRecord, terminal: 'done' | 'error' | 'watchdog'): void {
  rec.terminal = terminal
  rec.terminalAt = now()
}

/** True when a tool name routes through the MCP server (vs a builtin). */
export function isMcpToolName(name: string): boolean {
  return name.startsWith('mcp__')
}

/** Record the tool call the model just made (name only — arguments are never read). */
export function probeToolCall(rec: TurnProbeRecord, toolId: string, name: string): void {
  if (rec.tools.length >= MAX_TOOLS_PER_TURN) return
  const safeToolId = (toolId || `${name}:${rec.tools.length}`).slice(0, 128)
  rec.pending.set(safeToolId, { name: String(name || 'unknown').slice(0, 96), at: now(), viaMcp: isMcpToolName(name) })
}

/** Record the result that came back for a pending tool call. */
export function probeToolResult(
  rec: TurnProbeRecord,
  toolId: string,
  result: string | null | undefined,
  isError: boolean | undefined,
  images: unknown
): void {
  const safeToolId = (toolId || '').slice(0, 128)
  const pending = rec.pending.get(safeToolId)
  if (!pending) return
  rec.pending.delete(safeToolId)
  const chars = typeof result === 'string' ? Math.min(result.length, MAX_RESULT_CHARS_REPORTED) : 0
  const imageCount = images === undefined ? 0 : Array.isArray(images) ? images.length : 0
  const ms = Math.max(0, now() - pending.at)
  rec.tools.push({
    name: pending.name,
    ms,
    isError: Boolean(isError),
    resultChars: chars,
    images: imageCount,
    viaMcp: pending.viaMcp
  })
}

/**
 * Provider usage for one request of the turn (last-write wins, matching the
 * gauge). `requests` counts real turns, not the compaction summarizer.
 */
export function probeProviderUsage(
  rec: TurnProbeRecord,
  usage: { inputTokens?: number; outputTokens?: number; cachedTokens?: number } | undefined
): void {
  if (!usage) return
  const p = (rec.provider ??= {})
  if (typeof usage.inputTokens === 'number' && Number.isFinite(usage.inputTokens)) p.lastInputTokens = Math.max(0, Math.floor(usage.inputTokens))
  if (typeof usage.outputTokens === 'number' && Number.isFinite(usage.outputTokens)) p.lastOutputTokens = Math.max(0, Math.floor(usage.outputTokens))
  if (typeof usage.cachedTokens === 'number' && Number.isFinite(usage.cachedTokens)) p.cachedTokens = Math.max(0, Math.floor(usage.cachedTokens))
  p.requests = (p.requests ?? 0) + 1
}

/** Record the LOCAL token accounting for the turn (from `context_breakdown`). */
export function probeContextBreakdown(
  rec: TurnProbeRecord,
  ev: {
    systemPrompt: number
    memory: number
    skills: number
    tools: number
    mcp: number
    contextWindow: number
    compactionThreshold: number
    contextBefore?: number
    contextAfter?: number
    omittedBlocks?: string[]
  }
): void {
  rec.context = {
    systemPrompt: clampCount(ev.systemPrompt),
    memory: clampCount(ev.memory),
    skills: clampCount(ev.skills),
    tools: clampCount(ev.tools),
    mcp: clampCount(ev.mcp),
    contextWindow: clampCount(ev.contextWindow),
    compactionThreshold: clampCount(ev.compactionThreshold),
    ...(ev.contextBefore !== undefined ? { contextBefore: clampCount(ev.contextBefore) } : {}),
    ...(ev.contextAfter !== undefined ? { contextAfter: clampCount(ev.contextAfter) } : {}),
    ...(ev.omittedBlocks && ev.omittedBlocks.length ? { omittedBlocks: ev.omittedBlocks.slice(0, 12).map((s) => String(s).slice(0, 32)) } : {})
  }
}

function clampCount(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.floor(n))
}

/** Expose any pending calls as tools that never returned (end of turn). */
export function drainPendingTools(rec: TurnProbeRecord): void {
  for (const [id, pending] of rec.pending) {
    rec.tools.push({
      name: pending.name,
      ms: Math.max(0, now() - pending.at),
      isError: true,
      resultChars: 0,
      images: 0,
      viaMcp: pending.viaMcp
    })
    rec.pending.delete(id)
  }
}

/** Project the internal record to the wire DTO (what the owner reads). */
export function probeForWire(rec: TurnProbeRecord): WhatsAppTurnProbe {
  const finished = rec.terminalAt ?? now()
  return {
    jid: rec.jid,
    ...(rec.taskId ? { taskId: rec.taskId } : {}),
    turn: {
      kind: rec.kind,
      origin: rec.origin,
      ...(rec.skipped ? { skipped: rec.skipped } : {}),
      startedAt: rec.startedAt,
      durationMs: Math.max(0, finished - rec.startedAt),
      ...(rec.terminal === 'skipped' ? { terminal: 'skipped' as const } : {}),
      ...(rec.terminal === 'watchdog' ? { terminal: 'watchdog' as const } : {}),
      ...(rec.terminal === 'done' ? { terminal: 'done' as const, delivered: rec.delivered } : {}),
      ...(rec.terminal === 'error' ? { terminal: 'error' as const } : {})
    },
    ...(rec.context ? { context: rec.context } : {}),
    tools: [...rec.tools],
    ...(rec.provider ? { provider: { ...rec.provider } } : {}),
    policy: {
      autonomy: rec.gate.autonomy,
      noHumanInTheLoop: rec.gate.noHumanInTheLoop,
      allowlisted: rec.gate.allowlisted,
      externalSurface: rec.gate.externalSurface
    }
  }
}

/** An empty probe for a conversation with no turn yet (never fabricate). */
export function emptyProbe(jid: string, gate: TurnGateContext): WhatsAppTurnProbe {
  return {
    jid,
    tools: [],
    policy: {
      autonomy: gate.autonomy,
      noHumanInTheLoop: gate.noHumanInTheLoop,
      allowlisted: gate.allowlisted,
      externalSurface: gate.externalSurface
    }
  }
}

/**
 * The last-N ring: a bounded window of recent turns per JID. Keyed by JID so
 * `probeForWire(last(jid))` is always the turn the owner is looking at.
 */
export class TurnProbeLog {
  private readonly byJid = new Map<string, TurnProbeRecord[]>()

  /** Start a record; drops the oldest when the JID ring is full. */
  begin(jid: string, taskId: string, gate: TurnGateContext): TurnProbeRecord {
    const list = this.byJid.get(jid) ?? []
    const rec = beginTurnProbe(jid, taskId, gate)
    list.push(rec)
    while (list.length > MAX_TRACKED_TURNS_PER_JID) list.shift()
    this.byJid.set(jid, list)
    if (this.byJid.size > MAX_TRACKED_JIDS) {
      const oldest = this.byJid.keys().next().value
      if (oldest !== undefined) this.byJid.delete(oldest)
    }
    return rec
  }

  /** Find the in-flight record for a task id (tool events only carry the id). */
  findByTaskId(taskId: string): TurnProbeRecord | null {
    for (const list of this.byJid.values()) {
      for (let i = list.length - 1; i >= 0; i--) {
        const rec = list[i]
        if (rec && rec.taskId === taskId) return rec
      }
    }
    return null
  }

  /** The newest record for a JID. */
  latest(jid: string): TurnProbeRecord | null {
    const list = this.byJid.get(jid)
    return list && list.length ? (list[list.length - 1] ?? null) : null
  }

  clear(): void {
    this.byJid.clear()
  }
}
