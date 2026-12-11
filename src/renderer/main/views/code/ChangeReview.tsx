import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, X, FileText, AlertTriangle, ChevronDown, ChevronRight, RefreshCw, ListChecks } from 'lucide-react'
import { codexa, hasBridge } from '../../lib/api'
import { confirmDialog } from '../../lib/confirmDialog'
import { errorText } from '../../lib/format'
import { computeHunks } from '@shared/reviewHunks'
import { swallow } from '@shared/swallow'
import { pushToast } from '../../components/Toast'
import './ChangeReview.css'
export interface ReviewSummary {
  generationId: string
  createdAt: number
  status: 'pending' | 'approved' | 'rejected' | 'partial'
  incomplete: boolean
  files: Array<{ absPath: string; rel: string; status: 'pending' | 'approved' | 'rejected' }>
}
/**
 * The review panel. Lists every agent generation that touched files, grouped by
 * generation, with per-file Approve / Reject actions. Reject triggers a safe,
 * conflict-checked per-file revert (restore the pre-generation content), so an
 * unrelated later edit elsewhere in the same generation is untouched.
 *
 * Approve/reject decisions are persisted in the generation snapshot in the main
 * process, so they survive restarts and are attributable to the run.
 */
export function ChangeReview({ onChange }: { onChange?: () => void }) {
  // Per-hunk mode: file absPath → computed hunks + their decisions, loaded lazily.
  const [expandedFile, setExpandedFile] = useState<string | null>(null)
  const [fileHunks, setFileHunks] = useState<Record<string, { before: string; after: string; rel: string; rejected: Set<number> } | null>>({})
  const toggleFileHunks = useCallback(async (generationId: string | null, absPath: string) => {
    setExpandedFile((cur) => (cur === absPath ? null : absPath))
    if (!hasBridge) return
    setFileHunks((prev) => {
      if (prev[absPath]) return prev
      return { ...prev, [absPath]: null } // loading marker
    })
    if (!generationId) return
    try {
      const res = await codexa.getReviewFile(generationId, absPath)
      if (!res) {
        setFileHunks((prev) => ({ ...prev, [absPath]: null }))
        return
      }
      setFileHunks((prev) => ({
        ...prev,
        [absPath]: { before: res.before ?? '', after: res.after ?? '', rel: res.rel, rejected: new Set(res.review?.hunks?.filter((h) => h.status === 'rejected').map((h) => h.index) ?? []) }
      }))
    } catch (err) {
      swallow(err, 'ui.review_file_load_failed', { generationId, absPath })
      pushToast(`Could not load diff hunks: ${errorText(err, 'load failed')}`, 'error')
      setFileHunks((prev) => ({ ...prev, [absPath]: null }))
    }
  }, [])
  const [gens, setGens] = useState<ReviewSummary[]>([])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async () => {
    if (!hasBridge) return
    setLoading(true)
    try {
      const list = await codexa.listReviewGenerations('code')
      setGens(list ?? [])
    } catch (err) {
      swallow(err, 'ui.review_list_failed')
      setGens([])
    } finally {
      setLoading(false)
    }
  }, [])

  const rejectHunk = useCallback(async (generationId: string, absPath: string, hunkIndex: number) => {
    if (!hasBridge) return
    setBusy((prev) => new Set(prev).add(`${generationId}:${absPath}`))
    try {
      const res = await codexa.applyReviewHunks(generationId, absPath, [hunkIndex], false)
      if (res.applied < 0) {
        pushToast(res.message || 'Could not revert that hunk', 'warning', 6000)
        return
      }
      setFileHunks((prev) => {
        const entry = prev[absPath]
        if (!entry) return prev
        const rejected = new Set(entry.rejected).add(hunkIndex)
        return { ...prev, [absPath]: { ...entry, rejected } }
      })
      pushToast('Hunk reverted', 'info', 1500)
      onChange?.()
    } catch (err) {
      swallow(err, 'ui.review_hunk_reject_failed', { generationId, absPath, hunkIndex })
      pushToast(`Failed to revert hunk: ${errorText(err, 'unknown error')}`, 'error')
      await refresh()
    } finally {
      setBusy((prev) => {
        const next = new Set(prev)
        next.delete(`${generationId}:${absPath}`)
        return next
      })
    }
  }, [onChange, refresh])

  useEffect(() => {
    void refresh().catch((err) => swallow(err, 'ui.review_refresh_failed'))
  }, [refresh])

  const pendingGens = useMemo(() => gens.filter((g) => g.status !== 'approved'), [gens])
  const approvedCount = useMemo(() => gens.filter((g) => g.status === 'approved').length, [gens])

  const toggleExpand = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const setDecision = useCallback(
    async (genId: string, absPath: string, status: 'approved' | 'rejected') => {
      if (!hasBridge) return
      setBusy((prev) => new Set(prev).add(`${genId}:${absPath}`))
      try {
        if (status === 'rejected') {
          // Reject ⇒ restore the pre-generation content for this file only.
          // revert({ file }) is per-file and conflict-checked, so a file the
          // generation wrote and the user later edited will NOT be silently
          // overwritten — it aborts with a conflict the user can force.
          const res = await codexa.revertGeneration(genId, { file: absPath })
          if (!res.ok) {
            pushToast(res.message || 'Reject blocked — the file changed since the agent wrote it', 'warning', 7000)
            await refresh()
            return
          }
        }
        const ok = await codexa.setReviewFile(genId, absPath, { status })
        if (!ok) {
          pushToast('Could not record the review decision', 'error')
          return
        }
        pushToast(status === 'approved' ? 'Approved' : 'Rejected — restored to pre-change state', status === 'approved' ? 'success' : 'info', 2000)
        await refresh()
        onChange?.()
      } catch (err) {
        swallow(err, 'ui.review_decision_failed', { genId, absPath, status })
        pushToast(`Review action failed: ${errorText(err, 'unknown error')}`, 'error')
        await refresh()
      } finally {
        setBusy((prev) => {
          const next = new Set(prev)
          next.delete(`${genId}:${absPath}`)
          return next
        })
      }
    },
    [refresh, onChange]
  )

  const approveAll = useCallback(
    async (gen: ReviewSummary) => {
      try {
        for (const f of gen.files) {
          if (f.status === 'pending') await codexa.setReviewFile(gen.generationId, f.absPath, { status: 'approved' })
        }
        pushToast('All changes approved', 'success', 2000)
        await refresh()
        onChange?.()
      } catch (err) {
        swallow(err, 'ui.review_approve_all_failed', { generationId: gen.generationId })
        pushToast(`Failed to approve all changes: ${errorText(err, 'unknown error')}`, 'error')
        await refresh()
      }
    },
    [refresh, onChange]
  )

  const rejectAll = useCallback(
    async (gen: ReviewSummary) => {
      const confirmed = await confirmDialog(
        `Reject all ${gen.files.length} changed file${gen.files.length === 1 ? '' : 's'} in this generation? Each file is restored to its pre-change state; conflicts abort individually.`,
        { title: 'Reject all changes?', confirmLabel: 'Reject all' }
      )
      if (!confirmed) return
      try {
        for (const f of gen.files) {
          if (f.status !== 'rejected') await setDecision(gen.generationId, f.absPath, 'rejected')
        }
        await refresh()
        onChange?.()
      } catch (err) {
        swallow(err, 'ui.review_reject_all_failed', { generationId: gen.generationId })
        pushToast(`Failed to reject all changes: ${errorText(err, 'unknown error')}`, 'error')
        await refresh()
      }
    },
    [setDecision, refresh, onChange]
  )

  if (!hasBridge) return null

  return (
    <div className="cdx-review" role="region" aria-label="Review changes">
      <div className="cdx-review__head">
        <span className="cdx-review__title">Review changes</span>
        <span className="cdx-review__summary">
          {pendingGens.length} generation{pendingGens.length === 1 ? '' : 's'} awaiting review · {approvedCount} approved
        </span>
        <button type="button" className="cdx-review__refresh" onClick={() => { void refresh().catch((err) => swallow(err, 'ui.review_refresh_failed')) }} aria-label="Refresh" title="Refresh">
          <RefreshCw size={12} className={loading ? 'cdx-spin' : ''} />
        </button>
      </div>

      {loading && gens.length === 0 && (
        <p className="cdx-review__empty">Loading…</p>
      )}

      {!loading && pendingGens.length === 0 && (
        <p className="cdx-review__empty">No pending changes to review.</p>
      )}

      {pendingGens.map((gen) => {
        const open = expanded.has(gen.generationId)
        return (
          <div key={gen.generationId} className="cdx-review__gen">
            <div className="cdx-review__gen-head">
              <button type="button" className="cdx-review__gen-toggle" onClick={() => toggleExpand(gen.generationId)} aria-expanded={open}>
                {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                <span className="cdx-review__gen-id">run {gen.generationId.slice(0, 8)}</span>
                <span className="cdx-review__gen-meta">{gen.files.length} file{gen.files.length === 1 ? '' : 's'} · {gen.status}</span>
              </button>
              <div className="cdx-review__gen-actions">
                {gen.incomplete && <span className="cdx-review__incomplete"><AlertTriangle size={11} /> Partial snapshot</span>}
                <button type="button" className="cdx-review__btn" onClick={() => { void approveAll(gen).catch((err) => swallow(err, 'ui.review_approve_all_failed')) }}>Approve all</button>
                <button type="button" className="cdx-review__btn cdx-review__btn--danger" onClick={() => { void rejectAll(gen).catch((err) => swallow(err, 'ui.review_reject_all_failed')) }}>Reject all</button>
              </div>
            </div>
            {open && (
              <ul className="cdx-review__files">
                {gen.files.map((f) => {
                  const key = `${gen.generationId}:${f.absPath}`
                  const decision = f.status
                  const hunkOpen = expandedFile === f.absPath
                  const hunkLoaded = hunkOpen ? fileHunks[f.absPath] : undefined
                  const hunks = hunkLoaded ? computeHunks(hunkLoaded.before, hunkLoaded.after) : null
                  return (
                    <li key={f.absPath} className={`cdx-review__file cdx-review__file--${decision}`}>
                      <button
                        type="button"
                        className="cdx-review__hunktoggle"
                        onClick={() => { void toggleFileHunks(gen.generationId, f.absPath).catch((err) => swallow(err, 'ui.review_hunks_toggle_failed')) }}
                        aria-expanded={hunkOpen}
                        aria-label={`Toggle hunks for ${f.rel}`}
                        title="Show per-hunk approve/reject"
                      >
                        <ListChecks size={11} />
                      </button>
                      <FileText size={11} className="cdx-review__file-icon" />
                      <span className="cdx-review__file-path" title={f.absPath}>{f.rel}</span>
                      <span className="cdx-review__file-status">{decision}</span>
                      <button
                        type="button"
                        className="cdx-review__file-btn"
                        disabled={busy.has(key)}
                        onClick={() => { void setDecision(gen.generationId, f.absPath, 'approved').catch((err) => swallow(err, 'ui.review_approve_failed')) }}
                        aria-label={`Approve ${f.rel}`}
                        title="Keep this change"
                      >
                        <Check size={12} />
                      </button>
                      <button
                        type="button"
                        className="cdx-review__file-btn cdx-review__file-btn--danger"
                        disabled={busy.has(key)}
                        onClick={() => { void setDecision(gen.generationId, f.absPath, 'rejected').catch((err) => swallow(err, 'ui.review_reject_failed')) }}
                        aria-label={`Reject ${f.rel}`}
                        title="Restore to pre-change state"
                      >
                        <X size={12} />
                      </button>
                      {hunkOpen && (
                        <div className="cdx-review__hunks">
                          {hunkLoaded === null ? (
                            <p className="cdx-review__empty">Loading…</p>
                          ) : hunks && hunks.hunks.length > 0 ? (
                            hunks.hunks.map((h) => {
                              const rejected = hunkLoaded?.rejected.has(h.index) ?? false
                              return (
                                <div key={h.index} className={`cdx-review__hunk${rejected ? ' cdx-review__hunk--rejected' : ''}`}>
                                  <div className="cdx-review__hunk-head">
                                    <span className="cdx-review__hunk-header">{h.header}</span>
                                    <span className="cdx-review__hunk-stats">+{h.added} −{h.removed}</span>
                                    <button
                                      type="button"
                                      className="cdx-review__file-btn cdx-review__file-btn--danger"
                                      disabled={rejected || busy.has(`${gen.generationId}:${f.absPath}`)}
                                      onClick={() => { void rejectHunk(gen.generationId, f.absPath, h.index).catch((err) => swallow(err, 'ui.review_hunk_reject_failed')) }}
                                      aria-label={`Revert hunk ${h.index + 1}`}
                                      title={rejected ? 'Already reverted' : 'Revert this hunk (restore pre-change lines)'}
                                    >
                                      <X size={12} />
                                    </button>
                                  </div>
                                  <pre className="cdx-review__hunk-body">
                                    {h.lines.map((l, lineIdx) => (
                                      <span key={`${h.index}:${l.marker}:${lineIdx}:${l.text.slice(0, 20)}`} className={`cdx-review__hunk-line cdx-review__hunk-line--${l.marker === '+' ? 'add' : l.marker === '-' ? 'del' : 'ctx'}`}>
                                        <span className="cdx-review__hunk-marker">{l.marker}</span>{l.text}
                                      </span>
                                    ))}
                                  </pre>
                                </div>
                              )
                            })
                          ) : (
                            <p className="cdx-review__empty">No hunks — the agent's version equals the pre-change version.</p>
                          )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}
