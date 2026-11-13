import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkspaceId } from '@shared/types'
import type { RevertResult } from '@shared/ipc'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from '../components/Toast'

/** Per-generation revert state the timeline renders (keyed by taskId). */
export interface RevertEntry {
  reverted: boolean
  fileCount: number
  /**
   * Whether this generation touched files at all.
   *
   * THIS IS THE ONLY FILE SIGNAL THE RENDERER GETS — on purpose.
   *
   * The per-file contents and pre-images live in the main process
   * (GenerationSnapshotService) and are never shipped to the renderer: they
   * are the heavy part of a snapshot, and the renderer does not need them —
   * the revert itself is an IPC call.
   *
   * There used to be a `files?: Record<string, unknown>` field here instead,
   * and NOTHING EVER POPULATED IT. The per-turn "Revert with file changes"
   * modal was gated on that field's key count, so it was permanently false:
   * the modal could never open, and the file-revert path was unreachable
   * from the UI. `fileCount` is the truth the IPC already sends.
   */
  busy?: boolean
  /**
   * The snapshot is known to be incomplete (a file exceeded the capture budget or
   * its pre-image could not be read), so reverting will NOT restore everything
   * this run changed. Surfaced on the control so the user is warned BEFORE
   * committing rather than in the after-the-fact result message.
   */
  incomplete?: boolean
}

/**
 * Tracks which agent generations (timeline tasks) touched files and can be
 * reverted, and drives the per-generation Revert / Restore-again control.
 *
 * The heavy before/after file contents live in the main process
 * (GenerationSnapshotService); this hook only mirrors the light summary
 * (revertable? already reverted? how many files) and calls the revert IPC. It
 * refreshes on mount and whenever an agent run finishes (a `done` event), so a
 * generation becomes revertable as soon as its snapshot is recorded.
 *
 * `onReverted` fires ONLY on a successful apply so the caller can resync the
 * workspace it owns (e.g. the code editor's file tree + open buffers).
 */
export function useRevert(
  workspace: WorkspaceId | undefined,
  onReverted?: (res: RevertResult) => void
): {
  entries: Record<string, RevertEntry>
  revert: (generationId: string) => Promise<RevertResult | null>
  refresh: () => void
} {
  const [entries, setEntries] = useState<Record<string, RevertEntry>>({})
  const busyRef = useRef<Set<string>>(new Set())
  // Keep the latest callback without making `revert` re-identify on every render.
  const onRevertedRef = useRef(onReverted)
  useEffect(() => {
    onRevertedRef.current = onReverted
  }, [onReverted])

  const refresh = useCallback(() => {
    if (!hasBridge || !workspace) return
    void codexa
      .listRevertableGenerations(workspace)
      .then((list) => {
        setEntries((prev) => {
          const next: Record<string, RevertEntry> = {}
          for (const g of list) {
            // Preserve an in-flight `busy` flag across a refresh so a concurrent
            // revert's spinner doesn't flicker off when the list reloads.
            next[g.generationId] = {
              reverted: g.reverted,
              fileCount: g.fileCount,
              busy: prev[g.generationId]?.busy,
              ...(g.incomplete ? { incomplete: true } : {})
            }
          }
          return next
        })
      })
      .catch((err) => swallow(err, 'ui.revert_list_failed', { workspace }, 'warn'))
  }, [workspace])

  useEffect(() => {
    refresh()
  }, [refresh])

  // A finished run just recorded (or updated) its snapshot — refresh so its
  // Revert control appears without waiting for a navigation.
  useEffect(() => {
    if (!hasBridge || !workspace) return
    return codexa.onAgentEvent((e) => {
      if (e.type === 'done' && e.workspace === workspace) refresh()
    })
  }, [workspace, refresh])

  const setBusy = (id: string, busy: boolean): void =>
    setEntries((prev) => ({
      ...prev,
      [id]: {
        reverted: prev[id]?.reverted ?? false,
        fileCount: prev[id]?.fileCount ?? 0,
        busy,
        ...(prev[id]?.incomplete ? { incomplete: true } : {})
      }
    }))

  const revert = useCallback(async (generationId: string): Promise<RevertResult | null> => {
    if (!hasBridge || busyRef.current.has(generationId)) return null
    busyRef.current.add(generationId)
    setBusy(generationId, true)
    try {
      const res = await codexa.revertGeneration(generationId)
      setEntries((prev) => ({
        ...prev,
        [generationId]: {
          reverted: res.reverted,
          fileCount: prev[generationId]?.fileCount ?? 0,
          busy: false,
          ...(prev[generationId]?.incomplete ? { incomplete: true } : {})
        }
      }))
      if (res.ok) {
        pushToast(res.message, 'success')
        onRevertedRef.current?.(res)
      } else if (res.status === 'conflict') {
        // The safety stop: a file changed after the generation, or a file cannot
        // be safely restored. Nothing was written, so leave the control as-is.
        pushToast(res.message, 'warning', 7000)
      } else if (res.restored.length > 0 || res.deleted.length > 0) {
        // PARTIAL: some files DID change on disk even though the pass failed. This
        // used to fall through to an `info` toast carrying the SUCCESS message and
        // — worse — skipped `onReverted`, so the editor kept showing stale buffers
        // for files that had actually changed underneath it. Both are corrected:
        // an error-level toast that says it was partial, and a resync regardless.
        pushToast(res.message, 'error', 10000)
        onRevertedRef.current?.(res)
      } else {
        pushToast(res.message, 'error', 8000)
      }
      return res
    } catch (err) {
      setBusy(generationId, false)
      pushToast('Revert failed — please try again.', 'error')
      swallow(err, 'ui.revert_failed', { generationId }, 'warn')
      return null
    } finally {
      busyRef.current.delete(generationId)
    }
  }, [])

  return { entries, revert, refresh }
}
