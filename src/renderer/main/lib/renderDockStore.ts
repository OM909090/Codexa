import type { AgentEvent, ArtifactKind, OpenFile, WorkspaceId } from '@shared/types'

/** A live document/diagram the agent is rendering Canvas-style in the dock.
 *  (Distinct from the subagent artifact STORE's `Artifact` in useArtifacts.) */
export interface RenderArtifact {
  id: string
  kind: ArtifactKind
  title: string
  content: string
  /** True once the stream closed (agent finished typing it). */
  done: boolean
}

export interface DockFocusRequest {
  tabId: string
  nonce: number
}

/** Cap simultaneously-open artifacts so a runaway agent can't grow the dock. */
export const MAX_RENDER_ARTIFACTS = 8

/** Cap simultaneously-open file tabs per workspace. */
export const MAX_OPEN_FILES = 12

export interface WorkspaceArtifactSlice {
  artifacts: RenderArtifact[]
  focusRequest: DockFocusRequest | null
}

export interface WorkspaceFileTabsSlice {
  files: OpenFile[]
  focusRequest: DockFocusRequest | null
}

type ArtifactEvent = Extract<
  AgentEvent,
  { type: 'artifact_open' | 'artifact_delta' | 'artifact_close' }
>

function isArtifactEvent(e: AgentEvent): e is ArtifactEvent {
  return e.type === 'artifact_open' || e.type === 'artifact_delta' || e.type === 'artifact_close'
}

/**
 * Pure reducer for a single workspace's live rendered artifacts.
 *
 * Key invariants:
 * - Opening a brand-new artifact (or re-opening a completed one) appends it as
 *   newest and bumps `focusRequest` so the workspace auto-reveals and focuses it.
 * - Receiving a metadata-refresh `artifact_open` for an IN-PROGRESS artifact
 *   (when a model emits `kind`/`title` after `content`) updates `kind`/`title`
 *   in place WITHOUT wiping already-streamed `content`.
 * - Receiving `artifact_delta` for an unseen id synthesizes an entry so streamed
 *   content is never silently dropped.
 */
export function reduceRenderArtifactEvent(
  prev: WorkspaceArtifactSlice,
  e: ArtifactEvent,
  nextNonce: () => number
): WorkspaceArtifactSlice {
  if (e.type === 'artifact_open') {
    const existingIdx = prev.artifacts.findIndex((a) => a.id === e.artifactId)
    const existing = existingIdx !== -1 ? prev.artifacts[existingIdx] : undefined
    if (existing && !existing.done) {
      const nextArtifacts = prev.artifacts.slice()
      nextArtifacts[existingIdx] = {
        ...existing,
        kind: e.kind,
        title: e.title || existing.title
      }
      return {
        artifacts: nextArtifacts,
        focusRequest: prev.focusRequest
      }
    }
    const filtered = prev.artifacts.filter((a) => a.id !== e.artifactId)
    filtered.push({
      id: e.artifactId,
      kind: e.kind,
      title: e.title,
      content: '',
      done: false
    })
    const capped =
      filtered.length > MAX_RENDER_ARTIFACTS
        ? filtered.slice(filtered.length - MAX_RENDER_ARTIFACTS)
        : filtered
    return {
      artifacts: capped,
      focusRequest: { tabId: `artifact:${e.artifactId}`, nonce: nextNonce() }
    }
  }

  if (e.type === 'artifact_delta') {
    const existingIdx = prev.artifacts.findIndex((a) => a.id === e.artifactId)
    if (existingIdx === -1) {
      const nextArtifacts = [
        ...prev.artifacts,
        { id: e.artifactId, kind: 'markdown' as ArtifactKind, title: '', content: e.text, done: false }
      ]
      const capped =
        nextArtifacts.length > MAX_RENDER_ARTIFACTS
          ? nextArtifacts.slice(nextArtifacts.length - MAX_RENDER_ARTIFACTS)
          : nextArtifacts
      return {
        artifacts: capped,
        focusRequest: { tabId: `artifact:${e.artifactId}`, nonce: nextNonce() }
      }
    }
    const nextArtifacts = prev.artifacts.slice()
    const target = nextArtifacts[existingIdx]!
    nextArtifacts[existingIdx] = { ...target, content: target.content + e.text }
    return {
      artifacts: nextArtifacts,
      focusRequest: prev.focusRequest
    }
  }

  // artifact_close
  if (!prev.artifacts.some((a) => a.id === e.artifactId)) return prev
  return {
    artifacts: prev.artifacts.map((a) => (a.id === e.artifactId ? { ...a, done: true } : a)),
    focusRequest: prev.focusRequest
  }
}

export interface RenderArtifactStore {
  getSnapshot: (workspace: WorkspaceId) => WorkspaceArtifactSlice
  subscribe: (workspace: WorkspaceId, listener: () => void) => () => void
  dispatch: (event: AgentEvent) => void
  close: (workspace: WorkspaceId, id: string) => void
  clear: (workspace: WorkspaceId) => void
}

const EMPTY_ARTIFACT_SLICE: WorkspaceArtifactSlice = { artifacts: [], focusRequest: null }

/**
 * Per-workspace in-memory store for live rendered artifacts.
 * Pure & bridge-free so it can be unit-tested directly under Node.
 */
export function createRenderArtifactStore(): RenderArtifactStore {
  let seq = 0
  const nextNonce = () => ++seq
  const slices = new Map<WorkspaceId, WorkspaceArtifactSlice>()
  const listeners = new Map<WorkspaceId, Set<() => void>>()

  const notify = (ws: WorkspaceId) => {
    const set = listeners.get(ws)
    if (!set) return
    for (const fn of set) fn()
  }

  return {
    getSnapshot(workspace) {
      return slices.get(workspace) ?? EMPTY_ARTIFACT_SLICE
    },
    subscribe(workspace, listener) {
      let set = listeners.get(workspace)
      if (!set) {
        set = new Set()
        listeners.set(workspace, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    dispatch(event) {
      if (!isArtifactEvent(event)) return
      const ws = event.workspace
      const prev = slices.get(ws) ?? EMPTY_ARTIFACT_SLICE
      const next = reduceRenderArtifactEvent(prev, event, nextNonce)
      if (next === prev) return
      slices.set(ws, next)
      notify(ws)
    },
    close(workspace, id) {
      const prev = slices.get(workspace)
      if (!prev) return
      const nextArtifacts = prev.artifacts.filter((a) => a.id !== id)
      if (nextArtifacts.length === prev.artifacts.length) return
      slices.set(workspace, { ...prev, artifacts: nextArtifacts })
      notify(workspace)
    },
    clear(workspace) {
      if (!slices.has(workspace)) return
      slices.set(workspace, EMPTY_ARTIFACT_SLICE)
      notify(workspace)
    }
  }
}

/** Add or replace a file by path (last-opened wins → in-place live refresh),
 *  newest last, evicting the oldest past {@link MAX_OPEN_FILES}. */
export function upsertOpenFile(list: OpenFile[], f: OpenFile): OpenFile[] {
  const idx = list.findIndex((x) => x.path === f.path)
  if (idx !== -1) {
    const next = list.slice()
    next[idx] = f
    return next
  }
  const next = [...list, f]
  return next.length > MAX_OPEN_FILES ? next.slice(next.length - MAX_OPEN_FILES) : next
}

export interface FileTabsStore {
  getSnapshot: (workspace: WorkspaceId) => WorkspaceFileTabsSlice
  subscribe: (workspace: WorkspaceId, listener: () => void) => () => void
  openFile: (file: OpenFile, focus?: boolean) => void
  closeFile: (workspace: WorkspaceId, path: string) => void
  closeAll: (workspace: WorkspaceId) => void
}

const EMPTY_FILE_SLICE: WorkspaceFileTabsSlice = { files: [], focusRequest: null }

/**
 * Per-workspace in-memory store for open file viewer tabs.
 * Pure & bridge-free so it can be unit-tested directly under Node.
 */
export function createFileTabsStore(): FileTabsStore {
  let seq = 0
  const nextNonce = () => ++seq
  const slices = new Map<WorkspaceId, WorkspaceFileTabsSlice>()
  const listeners = new Map<WorkspaceId, Set<() => void>>()

  const notify = (ws: WorkspaceId) => {
    const set = listeners.get(ws)
    if (!set) return
    for (const fn of set) fn()
  }

  return {
    getSnapshot(workspace) {
      return slices.get(workspace) ?? EMPTY_FILE_SLICE
    },
    subscribe(workspace, listener) {
      let set = listeners.get(workspace)
      if (!set) {
        set = new Set()
        listeners.set(workspace, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
      }
    },
    openFile(file, focus = true) {
      const ws = file.workspace
      const prev = slices.get(ws) ?? EMPTY_FILE_SLICE
      const nextFiles = upsertOpenFile(prev.files, file)
      const focusRequest = focus
        ? { tabId: `file:${file.path}`, nonce: nextNonce() }
        : prev.focusRequest
      slices.set(ws, { files: nextFiles, focusRequest })
      notify(ws)
    },
    closeFile(workspace, path) {
      const prev = slices.get(workspace)
      if (!prev) return
      const nextFiles = prev.files.filter((f) => f.path !== path)
      if (nextFiles.length === prev.files.length) return
      slices.set(workspace, { ...prev, files: nextFiles })
      notify(workspace)
    },
    closeAll(workspace) {
      const prev = slices.get(workspace)
      if (!prev || prev.files.length === 0) return
      slices.set(workspace, { ...prev, files: [] })
      notify(workspace)
    }
  }
}
