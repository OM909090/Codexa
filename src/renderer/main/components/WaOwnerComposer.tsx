import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Send } from 'lucide-react'
import { agentMentionSuggestions, type MentionSuggestion } from '@shared/waMaster'
import { codexa, hasBridge } from '../lib/api'
import { pushToast } from './Toast'
import '../views/WhatsAppMaster.css'

/**
 * The owner writes to a WhatsApp chat from the desktop. In a GROUP, typing "@"
 * offers the agent tag (the summon); in a direct chat it never does, because the
 * rule is enforced by {@link agentMentionSuggestions}, not just by hiding UI.
 */
export function WaOwnerComposer({
  jid,
  kind,
  name,
  agentTag
}: {
  jid: string
  kind: 'dm' | 'group'
  name: string
  agentTag: string
}) {
  const [text, setText] = useState('')
  const [caret, setCaret] = useState(0)
  const [sending, setSending] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)

  // The "@word" being typed immediately before the caret, if any.
  const token = useMemo(() => {
    const upto = text.slice(0, caret)
    const m = /(^|\s)@([^\s@]*)$/.exec(upto)
    if (!m) return null
    const fragment = m[2] ?? ''
    return { fragment, start: upto.length - fragment.length - 1 }
  }, [text, caret])

  const suggestions: MentionSuggestion[] = token ? agentMentionSuggestions(jid, kind, agentTag, token.fragment) : []

  const apply = (s: MentionSuggestion): void => {
    if (!token) return
    const next = `${text.slice(0, token.start)}${s.insert} ${text.slice(caret)}`
    const pos = token.start + s.insert.length + 1
    setText(next)
    setCaret(pos)
    requestAnimationFrame(() => {
      ref.current?.setSelectionRange(pos, pos)
      ref.current?.focus()
    })
  }

  const send = (): void => {
    const body = text.trim()
    if (!body || sending || !hasBridge) return
    setSending(true)
    void codexa
      .whatsappOwnerSend(jid, body)
      .then((r) => {
        setText('')
        setCaret(0)
        if (r.mention) pushToast(`The agent was summoned in ${name}.`, 'info')
        if (!r.delivered) pushToast('WhatsApp is offline: the message is queued and sends on reconnect.', 'warning')
      })
      .catch((err) => pushToast(err instanceof Error ? err.message : String(err), 'error'))
      .finally(() => setSending(false))
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (suggestions.length > 0 && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault()
      apply(suggestions[0]!)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  }

  return (
    <div className="cdx-wam__owner">
      {suggestions.length > 0 ? (
        <ul className="cdx-wam__mentions" role="listbox" aria-label="Mention the agent">
          {suggestions.map((s) => (
            <li key={s.insert}>
              <button
                type="button"
                role="option"
                aria-selected={false}
                onMouseDown={(e) => {
                  e.preventDefault()
                  apply(s)
                }}
              >
                <strong>{s.insert}</strong> <span className="cdx-wam__muted">{s.hint}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="cdx-wam__owner-row">
        <textarea
          ref={ref}
          className="cdx-wam__input cdx-wam__textarea"
          rows={1}
          value={text}
          aria-label={`Message ${name}`}
          placeholder={kind === 'group' ? `Message ${name} (type @ to summon the agent)` : `Message ${name}`}
          onChange={(e) => {
            setText(e.target.value)
            setCaret(e.target.selectionStart ?? e.target.value.length)
          }}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={onKey}
        />
        <button type="button" className="cdx-wam__btn cdx-wam__btn--primary" onClick={send} disabled={!text.trim() || sending}>
          <Send size={13} /> Send
        </button>
      </div>
      {kind === 'dm' ? (
        <div className="cdx-wam__hint">Sent from your account. The agent steps back from this chat for five minutes.</div>
      ) : null}
    </div>
  )
}
