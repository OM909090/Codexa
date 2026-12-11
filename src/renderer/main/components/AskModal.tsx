import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { AskAnswer, AskQuestion, AskRequest } from '@shared/ipc'
import { codexa, hasBridge } from '../lib/api'
import { Modal } from './Modal'
import { Button } from './Button'
import { pushToast } from './Toast'
import { errorText } from '../lib/format'

const MAX_DONE_IDS = 200

/**
 * The `ask_questions` form. Listens for `ask:request` from the agent, shows a
 * modal with the questions (radios for single-select, checkboxes for multi, an
 * optional free-text box), and returns the owner's picks via `respondAsk`.
 *
 * Dismissing the form (Escape / backdrop / X / "Answer later") does NOT
 * answer — it defers, leaving the request unanswered for the backend's own
 * timeout/auto-resolve to handle. Only the explicit "Use recommended" and
 * "Submit" buttons send answers. If the backend auto-resolves first (its own
 * timeout, or the task was cancelled) it emits `ask:resolved` and the form
 * simply disappears without a second submit. Requests queue, so several
 * batches are answered one at a time.
 */
type Draft = Record<string, { values: string[]; text: string }>

function recommendedDraft(req: AskRequest): Draft {
  const out: Draft = {}
  for (const q of req.questions) {
    const rec = q.options.filter((o) => o.recommended).map((o) => o.value)
    out[q.id] = { values: rec.length > 0 ? (q.multi ? rec : [rec[0]!]) : [], text: '' }
  }
  return out
}

function toAnswers(req: AskRequest, draft: Draft): AskAnswer[] {
  return req.questions.map((q) => {
    const d = draft[q.id] ?? { values: [], text: '' }
    return { id: q.id, values: d.values, ...(d.text.trim() ? { text: d.text.trim() } : {}) }
  })
}

const optionRow: CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '6px 8px', borderRadius: 8, cursor: 'pointer' }

export function AskModal() {
  const [queue, setQueue] = useState<AskRequest[]>([])
  const [draft, setDraft] = useState<Draft>({})
  const [submitting, setSubmitting] = useState(false)
  // Ids already answered/dismissed, bounded FIFO so a long session cannot leak
  // memory while preventing late `ask:resolved` or double clicks from re-submitting.
  const done = useRef<Set<string>>(new Set())
  const markDone = useCallback((id: string) => {
    const set = done.current
    if (set.has(id)) return
    set.add(id)
    while (set.size > MAX_DONE_IDS) {
      const oldest = set.values().next().value
      if (oldest === undefined) break
      set.delete(oldest)
    }
  }, [])
  const current = queue[0] ?? null

  useEffect(() => {
    if (!hasBridge) return
    return codexa.onAskRequest((req) => {
      setQueue((prev) => (prev.some((r) => r.id === req.id) ? prev : [...prev, req]))
    })
  }, [])

  useEffect(() => {
    if (!hasBridge) return
    // Backend auto-resolved (timeout / cancelled) — drop the form; do NOT submit.
    return codexa.onAskResolved((id) => {
      markDone(id)
      setQueue((prev) => prev.filter((r) => r.id !== id))
    })
  }, [markDone])

  // Seed the draft with the recommended defaults whenever the visible request changes.
  useEffect(() => {
    if (current) setDraft(recommendedDraft(current))
  }, [current])

  const finish = useCallback(
    async (req: AskRequest, answers: AskAnswer[] | null) => {
      if (done.current.has(req.id)) {
        setQueue((prev) => prev.filter((r) => r.id !== req.id))
        return
      }
      markDone(req.id)
      if (answers && hasBridge) {
        setSubmitting(true)
        try {
          await codexa.respondAsk(req.id, answers)
        } catch (err) {
          done.current.delete(req.id)
          pushToast(`Failed to submit answers: ${errorText(err, 'IPC error')}`, 'error')
          return
        } finally {
          setSubmitting(false)
        }
      }
      setQueue((prev) => prev.filter((r) => r.id !== req.id))
    },
    [markDone]
  )

  if (!current) return null
  const req = current

  const toggle = (q: AskQuestion, value: string): void => {
    setDraft((prev) => {
      const cur = prev[q.id] ?? { values: [], text: '' }
      let values: string[]
      if (q.multi) values = cur.values.includes(value) ? cur.values.filter((v) => v !== value) : [...cur.values, value]
      else values = [value]
      return { ...prev, [q.id]: { ...cur, values } }
    })
  }
  const setText = (q: AskQuestion, text: string): void => {
    setDraft((prev) => ({ ...prev, [q.id]: { ...(prev[q.id] ?? { values: [] }), values: prev[q.id]?.values ?? [], text } }))
  }

  const submit = (): void => {
    void finish(req, toAnswers(req, draft))
  }
  const useRecommended = (): void => {
    void finish(req, toAnswers(req, recommendedDraft(req)))
  }
  // Defer: close without answering. finish(req, null) marks the request done
  // locally and drops it from the queue, but sends nothing to the backend.
  const defer = (): void => {
    void finish(req, null)
  }

  return (
    <Modal
      open
      onClose={defer}
      size="md"
      title={req.title || 'A few questions'}
      description="Pick your answers, or use the recommended defaults."
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={defer} disabled={submitting}>Answer later</Button>
          <Button variant="ghost" size="sm" onClick={useRecommended} disabled={submitting}>Use recommended</Button>
          <Button variant="solid" size="sm" onClick={submit} disabled={submitting}>
            {submitting ? 'Submitting…' : 'Submit'}
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {req.questions.map((q, i) => {
          const d = draft[q.id] ?? { values: [], text: '' }
          return (
            <div key={q.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontWeight: 600, fontSize: 14 }}>
                {req.questions.length > 1 ? `${i + 1}. ` : ''}{q.text}
              </div>
              {q.options.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {q.options.map((o) => (
                    <label key={o.value} style={optionRow}>
                      <input
                        type={q.multi ? 'checkbox' : 'radio'}
                        name={q.id}
                        checked={d.values.includes(o.value)}
                        onChange={() => toggle(q, o.value)}
                        style={{ marginTop: 2 }}
                      />
                      <span style={{ fontSize: 13 }}>
                        {o.label ?? o.value}
                        {o.recommended && (
                          <span style={{ marginLeft: 8, fontSize: 11, opacity: 0.7, border: '1px solid currentColor', borderRadius: 6, padding: '0 6px' }}>
                            recommended
                          </span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {(q.allowText || q.options.length === 0) && (
                <input
                  type="text"
                  value={d.text}
                  onChange={(e) => setText(q, e.target.value)}
                  placeholder={q.options.length === 0 ? 'Your answer' : 'Other (optional)'}
                  style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid var(--cdx-border, #3a3a3a)', background: 'transparent', color: 'inherit', fontSize: 13 }}
                />
              )}
            </div>
          )
        })}
      </div>
    </Modal>
  )
}
