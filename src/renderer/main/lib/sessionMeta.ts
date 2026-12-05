import { useCallback, useState } from 'react'
import type { SessionEntry } from '@shared/ipc'
import { codexa, hasBridge } from './api'

/**
 * Session metadata (pin / archive / rename).
 *
 * DURABLE FIRST (schema v42): the backend owns these now — `sessions`
 * carries `custom_title` (display-only rename), `pinned` and `archived`
 * (see `SessionRepository` / `session:rename` / `session:set-pinned` /
 * `session:set-archived`), and `SessionEntry` carries the values on every
 * list. `mergeBackendMeta` overlays them onto the local map, so a rename made
 * on one window shows in the other after its next list.
 *
 * localStorage (`cdx.session.meta.v1`) is the FALLBACK ONLY: it is written
 * when the backend call fails (no bridge, no database, IPC error) and it
 * still holds renames/pins made before the migration, which the backend
 * overlay leaves untouched where the row carries nothing. It is never the
 * source of truth once the backend has the field — a successful backend write
 * prunes the local copy of exactly the keys it wrote, so a later backend
 * change (e.g. clearing a rename) can never be shadowed by a stale local
 * value. The backend title is never overwritten: a rename is a display
 * override only, applied everywhere the session is listed (Dashboard +
 * Sidebar) through `displayTitle`.
 *
 * Consequence to be honest about: a rename does not change what the agent or
 * the knowledge graph calls the session, and there is no push channel for
 * metadata changes — a rename/pin made in another window appears here on the
 * next list refresh, not live.
 */

export const SESSION_META_KEY = 'cdx.session.meta.v1'

/**
 * Fired on `window` when a metadata write landed in the BACKEND. App +
 * Dashboard subscribe and re-list sessions so the fresh backend values
 * replace the stale rows they hold — the merged view gives backend fields
 * precedence, so without the re-list a rename/pin made here would briefly
 * keep showing the old backend value.
 */
export const SESSION_META_CHANGED_EVENT = 'codexa:session-meta-changed'

export interface SessionMetaEntry {
  pinned?: boolean
  archived?: boolean
  /** Display-only rename; empty/absent falls back to the backend title. */
  title?: string
}

export type SessionMeta = Record<string, SessionMetaEntry>

export function loadSessionMeta(): SessionMeta {
  try {
    const raw = localStorage.getItem(SESSION_META_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as SessionMeta
  } catch {
    return {}
  }
}

export function saveSessionMeta(meta: SessionMeta): void {
  try {
    localStorage.setItem(SESSION_META_KEY, JSON.stringify(meta))
  } catch {
    // Storage full / unavailable: metadata is a nicety, never fatal.
  }
}

/** Merge one patch into a meta map (shared by the fallback + prune paths). */
function applyMetaPatch(prev: SessionMeta, id: string, patch: SessionMetaPatch): SessionMeta {
  const next: SessionMeta = { ...prev }
  const merged = { ...(next[id] ?? {}), ...patch }
  // Drop empty entries so the stored map does not grow forever.
  if (!merged.pinned && !merged.archived && !merged.title) delete next[id]
  else next[id] = merged
  return next
}

/** Drop exactly the keys a patch carried from one entry (backend owns them now). */
function pruneMetaFields(prev: SessionMeta, id: string, patch: SessionMetaPatch): SessionMeta {
  const entry = prev[id]
  if (!entry) return prev
  const next: SessionMeta = { ...prev }
  const kept: SessionMetaEntry = { ...entry }
  if (patch.title !== undefined) delete kept.title
  if (patch.pinned !== undefined) delete kept.pinned
  if (patch.archived !== undefined) delete kept.archived
  if (!kept.pinned && !kept.archived && !kept.title) delete next[id]
  else next[id] = kept
  return next
}

/**
 * Overlay the durable backend fields from a freshly listed `SessionEntry[]`
 * onto the local metadata map. Backend wins wherever the entry carries a
 * field — including an explicit `false`, which is how an unpin/unarchive (or
 * a cleared rename made before the local fallback existed) clears a stale
 * local value. Where the entry carries nothing (a pre-v42 row, or a
 * store-less backend), the local entry is left untouched, so old local-only
 * renames/pins keep showing.
 *
 * Pure (returns a new map only when something changed); callers memoize it
 * over their session list.
 */
export function mergeBackendMeta(entries: SessionEntry[], local: SessionMeta): SessionMeta {
  let changed = false
  const next: SessionMeta = { ...local }
  for (const entry of entries) {
    const merged: SessionMetaEntry = { ...(next[entry.id] ?? {}) }
    let entryChanged = false
    if (entry.customTitle !== undefined && merged.title !== entry.customTitle) {
      merged.title = entry.customTitle
      entryChanged = true
    }
    if (entry.pinned !== undefined && merged.pinned !== entry.pinned) {
      merged.pinned = entry.pinned
      entryChanged = true
    }
    if (entry.archived !== undefined && merged.archived !== entry.archived) {
      merged.archived = entry.archived
      entryChanged = true
    }
    if (entryChanged) {
      next[entry.id] = merged
      changed = true
    }
  }
  return changed ? next : local
}

export function displayTitle(session: SessionEntry, meta: SessionMeta): string {
  // Backend rename first (durable), then the local fallback, then the stored title.
  const custom = session.customTitle?.trim() || meta[session.id]?.title?.trim()
  return custom || session.title || 'Untitled session'
}

export function isPinned(sessionId: string, meta: SessionMeta): boolean {
  return meta[sessionId]?.pinned === true
}

export function isArchived(sessionId: string, meta: SessionMeta): boolean {
  return meta[sessionId]?.archived === true
}

/** Pinned first, then most recently created — used by every session list. */
export function sortSessions<T extends SessionEntry>(sessions: T[], meta: SessionMeta): T[] {
  return [...sessions].sort((a, b) => {
    const pa = isPinned(a.id, meta) ? 0 : 1
    const pb = isPinned(b.id, meta) ? 0 : 1
    if (pa !== pb) return pa - pb
    return b.createdAt - a.createdAt
  })
}

export type SessionMetaPatch = Partial<SessionMetaEntry>

/**
 * Try the durable backend write for one metadata patch. True when the
 * backend accepted every key the patch carried. False when there is no bridge,
 * the preload predates the new methods, or a call rejected — the caller then
 * falls back to localStorage. Each patch key maps to its own backend call; a
 * patch carrying several keys writes each one (rename + pin + archive are
 * independent columns). A key that throws after an earlier key landed still
 * returns false, so the fallback also records it locally — harmless, because
 * the backend overlay shadows the local copy with the same value.
 */
async function tryBackendMeta(id: string, patch: SessionMetaPatch): Promise<boolean> {
  if (!hasBridge) return false
  try {
    if (patch.title !== undefined) {
      if (typeof codexa.renameSession !== 'function') return false
      await codexa.renameSession(id, patch.title ?? '')
    }
    if (patch.pinned !== undefined) {
      if (typeof codexa.setSessionPinned !== 'function') return false
      await codexa.setSessionPinned(id, patch.pinned)
    }
    if (patch.archived !== undefined) {
      if (typeof codexa.setSessionArchived !== 'function') return false
      await codexa.setSessionArchived(id, patch.archived)
    }
    return true
  } catch {
    return false
  }
}

/**
 * Owns the session metadata map for the app. App.tsx holds the single
 * instance and passes `meta` + `updateMeta` down to Sidebar and Dashboard
 * so a pin/rename in one place is reflected in the other immediately.
 *
 * `updateMeta` writes the BACKEND first (schema v42) and only falls back to
 * localStorage when the backend call fails — the in-memory state is updated
 * on the fallback path only. On success the written keys are pruned from the
 * local copy (the backend owns them now) and
 * {@link SESSION_META_CHANGED_EVENT} fires so App + Dashboard re-list and
 * pick the fresh backend values up; until that re-list lands the row briefly
 * keeps showing its previous backend value.
 */
export function useSessionMeta(): [SessionMeta, (id: string, patch: SessionMetaPatch) => void] {
  const [meta, setMeta] = useState<SessionMeta>(loadSessionMeta)
  const updateMeta = useCallback((id: string, patch: SessionMetaPatch) => {
    void tryBackendMeta(id, patch).then((ok) => {
      if (ok) {
        // The backend owns these fields now: drop any stale local fallback
        // copy of exactly the keys written, then tell the lists to re-fetch.
        setMeta((prev) => {
          const next = pruneMetaFields(prev, id, patch)
          saveSessionMeta(next)
          return next
        })
        window.dispatchEvent(new CustomEvent(SESSION_META_CHANGED_EVENT))
        return
      }
      // Backend unavailable/failed: localStorage is the fallback, exactly as
      // before — the change still shows in this window.
      setMeta((prev) => {
        const next = applyMetaPatch(prev, id, patch)
        saveSessionMeta(next)
        return next
      })
    })
  }, [])
  return [meta, updateMeta]
}
