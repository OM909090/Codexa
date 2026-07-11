import type { WorkspaceId } from '@shared/types'

/** Hash-routed top-level views. */
export type ViewId = 'dashboard' | 'code' | 'browser' | 'telegram' | 'whatsapp' | 'knowledge' | 'orchestrator' | 'marketplace' | 'settings'

export const VIEW_IDS: readonly ViewId[] = ['dashboard', 'code', 'browser', 'telegram', 'whatsapp', 'knowledge', 'orchestrator', 'marketplace', 'settings']

export function isViewId(v: string): v is ViewId {
  return (VIEW_IDS as readonly string[]).includes(v)
}

export function viewFromHash(): ViewId {
  const h = window.location.hash.replace(/^#\/?/, '')
  return isViewId(h) ? h : 'dashboard'
}

export const VIEW_TITLE: Record<ViewId, string> = {
  dashboard: 'Dashboard',
  code: 'Code',
  browser: 'Browser',
  telegram: 'Telegram',
  whatsapp: 'WhatsApp',
  knowledge: 'Knowledge',
  orchestrator: 'Swarm',
  marketplace: 'Marketplace',
  settings: 'Settings'
}

/** Maps a view to the workspace its chat traffic belongs to (where applicable). */
export const VIEW_WORKSPACE: Partial<Record<ViewId, WorkspaceId>> = {
  dashboard: 'assistant',
  code: 'code',
  telegram: 'telegram',
  whatsapp: 'whatsapp'
}

export const WORKSPACE_ACCENT: Record<WorkspaceId, string> = {
  assistant: 'var(--cdx-ws-assistant)',
  code: 'var(--cdx-ws-code)',
  telegram: 'var(--cdx-ws-telegram)',
  whatsapp: 'var(--cdx-ws-whatsapp)'
}

/**
 * Knowledge-graph node colors, keyed by node type. Uses only design tokens
 * (workspace accents + semantic state colors) so the graph reads coherently in
 * both themes. Unknown types fall back via KG_NODE_COLOR().
 */
export const KG_NODE_ACCENT: Record<string, string> = {
  person: 'var(--cdx-ws-whatsapp)',
  project: 'var(--cdx-accent-secondary)',
  file: 'var(--cdx-ws-code)',
  topic: 'var(--cdx-state-info)',
  decision: 'var(--cdx-state-warning)',
  fact: 'var(--cdx-state-success)',
  session: 'var(--cdx-text-muted)',
  organization: 'var(--cdx-accent-secondary)',
  tool: 'var(--cdx-text-tertiary)',
  url: 'var(--cdx-state-info)',
  event: 'var(--cdx-amber-400)'
}

export function KG_NODE_COLOR(type: string): string {
  return KG_NODE_ACCENT[type] ?? 'var(--cdx-text-secondary)'
}
