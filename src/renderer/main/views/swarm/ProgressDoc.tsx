import { useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Plus } from 'lucide-react'
import { ago, sectionLabel, type SwarmDocEntry } from './labels'

/**
 * The shared progress document.
 *
 * This is the swarm's coordination surface, not a log: every agent reads and
 * writes it, and each entry is handed to the peers that have not seen it yet.
 * Showing it as a first-class panel matters because it is the only place where
 * "what does the swarm collectively know" is answerable — and because an operator
 * can write into it too, which is the simplest way to correct a whole swarm at
 * once rather than steering agents one at a time.
 *
 * Append-only, so it renders newest-first with no edit affordance.
 */
export function ProgressDoc({
  doc,
  revision,
  onNote
}: {
  doc: SwarmDocEntry[]
  revision: number
  onNote: (input: { section: string; title: string; body: string }) => void
}) {
  const [open, setOpen] = useState(true)
  const [filter, setFilter] = useState<string>('all')
  const [composing, setComposing] = useState(false)

  const sections = useMemo(() => {
    const set = new Set<string>()
    for (const e of doc) set.add(e.section)
    return [...set]
  }, [doc])

  const rows = useMemo(() => {
    const list = filter === 'all' ? doc : doc.filter((e) => e.section === filter)
    return [...list].reverse()
  }, [doc, filter])

  return (
    <section className={`cdx-swarm__docpane ${open ? 'open' : 'closed'}`}>
      <header className="cdx-swarm__dochead">
        <button className="cdx-swarm__doctoggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          Shared progress document
        </button>
        <span className="cdx-swarm__docrev">rev {revision}</span>
        {open && sections.length > 1 && (
          <div className="cdx-swarm__docfilters">
            <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>
              all
            </button>
            {sections.map((s) => (
              <button key={s} className={filter === s ? 'on' : ''} onClick={() => setFilter(s)}>
                {sectionLabel(s)}
              </button>
            ))}
          </div>
        )}
        <button className="cdx-swarm__docadd" onClick={() => setComposing((v) => !v)} title="Add a note every agent will see">
          <Plus size={13} /> Note
        </button>
      </header>

      {open && composing && <NoteComposer onSubmit={(input) => { onNote(input); setComposing(false) }} onCancel={() => setComposing(false)} />}

      {open && (
        <div className="cdx-swarm__doclist">
          {rows.length === 0 ? (
            <p className="cdx-swarm__muted">
              Empty. Agents write here as they decide things, find problems, and finish work — and every peer is handed
              what it has not seen yet.
            </p>
          ) : (
            rows.map((e) => (
              <article key={e.id} className={`cdx-swarm__entry section-${e.section}`}>
                <header>
                  <span className="cdx-swarm__erev">#{e.rev}</span>
                  <span className="cdx-swarm__esection">{sectionLabel(e.section)}</span>
                  <span className="cdx-swarm__eauthor">{e.author}</span>
                  <span className="cdx-swarm__etitle">{e.title}</span>
                  <span className="cdx-swarm__eago">{ago(e.at)}</span>
                </header>
                <p>{e.body}</p>
                {e.refs.length > 0 && (
                  <footer>
                    {e.refs.slice(0, 8).map((r) => (
                      <code key={r}>{r}</code>
                    ))}
                  </footer>
                )}
              </article>
            ))
          )}
        </div>
      )}
    </section>
  )
}

function NoteComposer({
  onSubmit,
  onCancel
}: {
  onSubmit: (input: { section: string; title: string; body: string }) => void
  onCancel: () => void
}) {
  const [section, setSection] = useState('decision')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const valid = title.trim().length > 0 && body.trim().length > 0
  return (
    <div className="cdx-swarm__composer">
      <div className="cdx-swarm__crow">
        <select value={section} onChange={(e) => setSection(e.target.value)} aria-label="Section">
          <option value="plan">Plan</option>
          <option value="decision">Decision</option>
          <option value="finding">Finding</option>
          <option value="blocker">Blocker</option>
          <option value="progress">Progress</option>
        </select>
        <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" aria-label="Title" />
      </div>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        rows={3}
        placeholder="What every agent should know…"
        aria-label="Body"
      />
      <div className="cdx-swarm__cactions">
        <button onClick={onCancel}>Cancel</button>
        <button className="primary" disabled={!valid} onClick={() => onSubmit({ section, title: title.trim(), body: body.trim() })}>
          Add to document
        </button>
      </div>
    </div>
  )
}
