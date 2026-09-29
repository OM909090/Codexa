import type { SwarmCapability, SwarmMessageKind } from '@shared/swarm'

/**
 * Renderer-side labels for the swarm vocabulary. Kept in one place so the graph,
 * the inspector, and the progress document all describe a capability or a message
 * the same way.
 */

export type {
  SwarmAgent,
  SwarmAgentDoc,
  SwarmDocEntry,
  SwarmKgLink,
  SwarmMessage,
  SwarmTraceEntry
} from '@shared/swarm'

export const CAPABILITY_LABELS: Record<SwarmCapability, string> = {
  read: 'read',
  search: 'search',
  write: 'write files',
  shell: 'run commands',
  web: 'web',
  browser: 'browser',
  docs: 'documents',
  knowledge: 'knowledge'
}

export const MESSAGE_LABELS: Record<SwarmMessageKind, string> = {
  dispatch: 'dispatched',
  progress: 'progress',
  doc: 'wrote to the document',
  handoff: 'handed off',
  result: 'reported',
  steer: 'steered',
  blocked: 'blocked'
}

export const SECTION_LABELS: Record<string, string> = {
  plan: 'Plan',
  progress: 'Progress',
  decision: 'Decision',
  finding: 'Finding',
  handoff: 'Hand-off',
  blocker: 'Blocker'
}

export function sectionLabel(section: string): string {
  return SECTION_LABELS[section] ?? section
}

export function fmtTokens(n: number): string {
  if (!n) return '0'
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(2)}M`
}

/**
 * Format a USD cost, or `—` when `tokens` were spent and no cost was computed.
 *
 * Cost is only available for providers that publish per-token pricing (in
 * practice OpenRouter). Printing `$0.00` for the rest asserted the run was free.
 */
export function fmtUsd(n: number, tokens = 0): string {
  if (!n) return tokens > 0 ? '—' : '$0.00'
  if (n < 0.01) return `$${n.toFixed(4)}`
  if (n < 1) return `$${n.toFixed(3)}`
  return `$${n.toFixed(2)}`
}

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const mm = Math.floor(s / 60)
  if (mm < 60) return `${mm}:${String(s % 60).padStart(2, '0')}`
  return `${Math.floor(mm / 60)}h ${mm % 60}m`
}

export function ago(at: number): string {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h`
}
