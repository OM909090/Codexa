/**
 * Per-project workspace-state persistence for the Code view.
 *
 * LocalStorage, keyed by the canonical project root (the realpath the explorer
 * already uses). PURE parsing lives in `@shared/workspaceState`; this module
 * owns the I/O, the bounded write queue and the one-shot migration from the
 * legacy v0 fragment keys (`cdx.code.agentW`, `cdx.code.treeW`,
 * `cdx.explorer.expanded:<root>`) — which were per-window, not per-project for
 * agentW/treeW.
 */
import {
  WORKSPACE_STATE_VERSION,
  emptyWorkspaceState,
  parseWorkspaceState,
  type WorkspaceStateV1
} from '@shared/workspaceState'
import { swallow } from '@shared/swallow'
const KEY_PREFIX = 'cdx.workspace.v1:'
const LEGACY_AGENT_W = 'cdx.code.agentW'
const LEGACY_TREE_W = 'cdx.code.treeW'
const LEGACY_EXPANDED = 'cdx.explorer.expanded'
const MAX_PROJECTS = 20
const MAX_BYTES = 256 * 1024
const MIGRATED_MARKER = 'cdx.workspace.migrated'
function keyFor(projectRoot: string): string {
  // The realpath is unique per project and contains no characters that need escaping.
  return `${KEY_PREFIX}${projectRoot}`
}
/** True when the state is small enough to store (never exceed the cap). */
function fits(payload: string): boolean {
  return payload.length <= MAX_BYTES
}
/** List our own per-project keys (best-effort — never throws). */
function ourKeys(): string[] {
  try {
    const out: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(KEY_PREFIX)) out.push(k)
    }
    return out
  } catch (err) {
    swallow(err, 'ui.workspace_state_keys_failed', {}, 'warn')
    return []
  }
}
/** Drop the least recently used project entries when over the cap. */
function evictIfNeeded(keepKey: string): void {
  const keys = ourKeys()
  if (keys.length <= MAX_PROJECTS) return
  const stamped = keys
    .filter((k) => k !== keepKey)
    .map((k) => {
      try {
        const raw = localStorage.getItem(k)
        const parsed = raw ? (JSON.parse(raw) as { updatedAt?: unknown }) : null
        return { key: k, updatedAt: typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : 0 }
      } catch {
        return { key: k, updatedAt: 0 }
      }
    })
    .sort((a, b) => a.updatedAt - b.updatedAt)
  const toDrop = stamped.slice(0, stamped.length - MAX_PROJECTS + 1)
  for (const { key } of toDrop) {
    try {
      localStorage.removeItem(key)
    } catch {
      // key already gone — fine
    }
  }
}
/** Read + normalise one project's state (round-tripped through parse so corrupt
 *  or legacy documents become a clean v1 slate rather than throwing). */
export function readWorkspaceState(projectRoot: string): WorkspaceStateV1 {
  const key = keyFor(projectRoot)
  let raw: string | null = null
  try {
    raw = localStorage.getItem(key)
  } catch (err) {
    swallow(err, 'ui.workspace_state_read_failed', { root: projectRoot }, 'warn')
    return emptyWorkspaceState(projectRoot)
  }
  if (raw === null) {
    const legacy = readLegacyState(projectRoot)
    if (legacy) return legacy
    return emptyWorkspaceState(projectRoot)
  }
  try {
    return parseWorkspaceState(JSON.parse(raw), projectRoot)
  } catch (err) {
    swallow(err, 'ui.workspace_state_parse_failed', { root: projectRoot }, 'warn')
    return emptyWorkspaceState(projectRoot)
  }
}
/**
 * True when a real v1 document already exists for this project (not just a
 * migratable legacy fragment or the implicit empty slate). Used to decide
 * whether the global default layout applies: a project the user has configured
 * must never have its layout silently reset on reopen.
 */
export function hasPersistedWorkspaceLayout(projectRoot: string): boolean {
  try {
    return localStorage.getItem(keyFor(projectRoot)) !== null
  } catch (err) {
    swallow(err, 'ui.workspace_exists_failed', { root: projectRoot }, 'warn')
    return false
  }
}
function readLegacyState(projectRoot: string): WorkspaceStateV1 | null {
  // Only migrate once per install: the legacy keys belong to the OLD single
  // window, not to this project, so we infer rather than copy 1:1 semantics.
  try {
    if (localStorage.getItem(MIGRATED_MARKER)) return null
  } catch {
    return null
  }
  const out = emptyWorkspaceState(projectRoot)
  let touched = false
  try {
    const w = Number(localStorage.getItem(LEGACY_AGENT_W))
    if (Number.isFinite(w) && w > 0) {
      out.layout.agentWidth = Math.min(620, Math.max(260, w))
      touched = true
    }
    const s = Number(localStorage.getItem(LEGACY_TREE_W))
    if (Number.isFinite(s) && s > 0) {
      out.layout.sidebarWidth = Math.min(520, Math.max(160, s))
      touched = true
    }
    const exp = localStorage.getItem(`${LEGACY_EXPANDED}:${projectRoot}`)
    if (exp) {
      const paths = JSON.parse(exp) as unknown
      if (Array.isArray(paths)) {
        out.expandedFolders = paths.filter((p): p is string => typeof p === 'string').slice(0, 400)
        touched = true
      }
    }
  } catch (err) {
    swallow(err, 'ui.workspace_state_legacy_failed', { root: projectRoot }, 'warn')
  }
  try {
    localStorage.setItem(MIGRATED_MARKER, String(Date.now()))
  } catch {
    // best-effort
  }
  return touched ? out : null
}
export function writeWorkspaceState(state: WorkspaceStateV1): void {
  const root = state.projectRoot.trim()
  if (!root) return
  const normalized = parseWorkspaceState(state, root)
  let payload: string
  try {
    payload = JSON.stringify(normalized)
  } catch (err) {
    swallow(err, 'ui.workspace_state_serialize_failed', { root }, 'warn')
    return
  }
  if (!fits(payload)) {
    // Never exceed the budget — fall back to a trimmed document rather than fail.
    const trimmed: WorkspaceStateV1 = {
      ...normalized,
      editor: { ...normalized.editor, cursors: {}, scrolls: {}, openFiles: normalized.editor.openFiles.slice(0, 20) },
      expandedFolders: normalized.expandedFolders.slice(0, 100)
    }
    payload = JSON.stringify(trimmed)
    if (!fits(payload)) return
  }
  const key = keyFor(root)
  try {
    localStorage.setItem(key, payload)
    evictIfNeeded(key)
  } catch (err) {
    swallow(err, 'ui.workspace_state_write_failed', { root }, 'warn')
  }
}
/** Remove a project's persisted state (e.g. on project removal). */
export function forgetWorkspaceState(projectRoot: string): void {
  try {
    localStorage.removeItem(keyFor(projectRoot))
  } catch (err) {
    swallow(err, 'ui.workspace_state_forget_failed', { root: projectRoot }, 'warn')
  }
}
/** Snapshot for tests / diagnostics. */
export const WORKSPACE_STATE_STORAGE_KEY = KEY_PREFIX
export const CURRENT_WORKSPACE_VERSION = WORKSPACE_STATE_VERSION
