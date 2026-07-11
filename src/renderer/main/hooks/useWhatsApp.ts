import { useCallback, useEffect, useRef, useState } from 'react'
import type { WhatsAppContact, WhatsAppMessage, WhatsAppState } from '@shared/types'
import { codexa, hasBridge } from '../lib/api'

const EMPTY_STATE: WhatsAppState = {
  status: 'disconnected',
  autoReply: true,
  contactCount: 0
}

/** Per-JID rolling message log (most recent last), capped for memory. */
const MAX_PER_JID = 200

/**
 * Live WhatsApp workspace state: subscribes to the backend's status/QR,
 * contact registry, and per-message stream, and exposes the control actions
 * (connect, unlink, pause a contact, toggle auto-reply).
 */
export function useWhatsApp() {
  const [state, setState] = useState<WhatsAppState>(EMPTY_STATE)
  const [contacts, setContacts] = useState<WhatsAppContact[]>([])
  const [messages, setMessages] = useState<Record<string, WhatsAppMessage[]>>({})
  const aliveRef = useRef(true)

  useEffect(() => {
    if (!hasBridge) return
    aliveRef.current = true
    void codexa.whatsappGetState().then((s) => aliveRef.current && setState(s)).catch(() => undefined)
    void codexa.whatsappListContacts().then((c) => aliveRef.current && setContacts(c)).catch(() => undefined)

    const subs = [
      codexa.onWhatsAppState((s) => setState(s)),
      codexa.onWhatsAppContacts((c) => setContacts(c)),
      codexa.onWhatsAppMessage((m) =>
        setMessages((prev) => {
          const list = prev[m.jid] ?? []
          const next = [...list, m].slice(-MAX_PER_JID)
          return { ...prev, [m.jid]: next }
        })
      )
    ]
    return () => {
      aliveRef.current = false
      for (const u of subs) u()
    }
  }, [])

  const connect = useCallback(() => {
    if (hasBridge) void codexa.whatsappConnect()
  }, [])
  const disconnect = useCallback(() => {
    if (hasBridge) void codexa.whatsappDisconnect()
  }, [])
  const setPaused = useCallback((jid: string, paused: boolean) => {
    if (hasBridge) void codexa.whatsappPauseContact(jid, paused)
  }, [])
  const setAutoReply = useCallback((on: boolean) => {
    if (hasBridge) void codexa.whatsappSetAutoReply(on)
  }, [])

  const refresh = useCallback(() => {
    if (!hasBridge) return
    void codexa.whatsappGetState().then((s) => aliveRef.current && setState(s)).catch(() => undefined)
    void codexa.whatsappListContacts().then((c) => aliveRef.current && setContacts(c)).catch(() => undefined)
  }, [])

  /**
   * Load a thread's persisted history from disk and merge it under the live
   * tail, so reopening a conversation (or relaunching the app) shows the full
   * history instead of an empty pane. Idempotent: persisted rows replace the
   * current buffer for that JID.
   */
  const loadHistory = useCallback((jid: string) => {
    if (!hasBridge) return
    void codexa
      .whatsappListMessages(jid)
      .then((history) => {
        if (!aliveRef.current || history.length === 0) return
        setMessages((prev) => ({ ...prev, [jid]: history.slice(-MAX_PER_JID) }))
      })
      .catch(() => undefined)
  }, [])

  return { state, contacts, messages, connect, disconnect, setPaused, setAutoReply, refresh, loadHistory }
}
