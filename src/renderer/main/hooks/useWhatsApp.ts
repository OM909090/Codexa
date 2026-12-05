import { useCallback, useEffect, useRef, useState } from 'react'
import type { WhatsAppContact, WhatsAppMessage, WhatsAppState } from '@shared/types'
import type { WhatsAppContactLearning, WhatsAppKnowledgeCountResult } from '@shared/ipc'
import { swallow } from '@shared/swallow'
import { codexa, hasBridge } from '../lib/api'

const EMPTY_STATE: WhatsAppState = {
  status: 'disconnected',
  autoReply: true,
  contactCount: 0
}

/** Per-JID rolling message log (most recent last), capped for memory. */
const MAX_PER_JID = 2000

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
    // The live subscriptions below still deliver state; a failed seed is logged.
    void codexa
      .whatsappGetState()
      .then((s) => aliveRef.current && setState(s))
      .catch((err) => swallow(err, 'ui.wa_state_load_failed', {}, 'warn'))
    void codexa
      .whatsappListContacts()
      .then((c) => aliveRef.current && setContacts(c))
      .catch((err) => swallow(err, 'ui.wa_contacts_load_failed', {}, 'warn'))

    const subs = [
      codexa.onWhatsAppState((s) => setState(s)),
      codexa.onWhatsAppContacts((c) => setContacts(c)),
      codexa.onWhatsAppMessage((m) =>
        setMessages((prev) => {
          const list = prev[m.jid] ?? []
          // A reaction re-emit (Item 4) carries the SAME waId as the message
          // already shown: replace that row in place instead of appending a
          // second copy. A message without a waId (or a genuinely new one)
          // still appends.
          const idx = m.waId ? list.findIndex((x) => x.waId === m.waId) : -1
          if (idx >= 0) {
            const next = [...list]
            next[idx] = m
            return { ...prev, [m.jid]: next }
          }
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

  // Every action RETURNS its promise. They used to fire-and-forget with no
  // catch, so a rejected unlink (rate limit, bridge error) looked exactly like a
  // successful one and the caller had no way to tell the user.
  const connect = useCallback(async (): Promise<void> => {
    if (hasBridge) await codexa.whatsappConnect()
  }, [])
  const disconnect = useCallback(async (): Promise<void> => {
    if (hasBridge) await codexa.whatsappDisconnect()
  }, [])
  const setPaused = useCallback(async (jid: string, paused: boolean): Promise<void> => {
    if (hasBridge) await codexa.whatsappPauseContact(jid, paused)
  }, [])
  const setAutoReply = useCallback(async (on: boolean): Promise<void> => {
    if (hasBridge) await codexa.whatsappSetAutoReply(on)
  }, [])

  /** Re-read status and contacts — after forcing a full store re-sync first,
   *  so a refresh actually pulls chats that arrived while the app was offline
   *  (not just re-reads memory). Applies whichever half succeeded, then
   *  rejects if either failed. */
  const refresh = useCallback(async (): Promise<void> => {
    if (!hasBridge) return
    await codexa.whatsappSyncNow().catch((err) => swallow(err, 'ui.wa_sync_failed', {}, 'warn'))
    const [s, c] = await Promise.allSettled([codexa.whatsappGetState(), codexa.whatsappListContacts()])
    if (aliveRef.current) {
      if (s.status === 'fulfilled') setState(s.value)
      if (c.status === 'fulfilled') setContacts(c.value)
    }
    const failed = [s, c].find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed) throw failed.reason
  }, [])
  /** Owner-only fetch of what the proxy has learned about ONE contact — the
   *  profile it holds + the notes it wrote scoped to THIS chat. Read BARE
   *  (no side effects); renders in the pane's Learning drawer. */
  const getContactLearning = useCallback(async (jid: string): Promise<WhatsAppContactLearning | null> => {
    if (!hasBridge) return null
    return codexa.getWhatsAppContactLearning(jid)
  }, [])

  /** Owner-only read of the live knowledge-graph node count for ONE chat's
   *  exact scope (`whatsapp#<jid>`) — the Memory panel's per-chat count.
   *  Null when the bridge has no such IPC (an older preload) or the store
   *  cannot count; the panel keeps its '—' then. */
  const getKnowledgeCount = useCallback(async (jid: string): Promise<WhatsAppKnowledgeCountResult | null> => {
    if (!hasBridge) return null
    return codexa.whatsappKnowledgeCount(jid)
  }, [])
  /** Owner-only action: hard-forget the proxy's knowledge of ONE contact —
   *  scoped notes + per-contact profile wiped. No undos. */
  const forgetContact = useCallback(async (jid: string): Promise<void> => {
    if (!hasBridge) return
    await codexa.whatsappForgetContact(jid)
  }, [])
  /** Owner accepts a staged profile write for ONE contact. Applies it. */
  const acceptStagedWrite = useCallback(async (jid: string, stagedId: string) => {
    if (!hasBridge) return null
    return codexa.whatsappAcceptStagedWrite(jid, stagedId)
  }, [])
  /** Owner rejects a staged profile write — profile stays as-is. */
  const rejectStagedWrite = useCallback(async (jid: string, stagedId: string) => {
    if (!hasBridge) return false
    return codexa.whatsappRejectStagedWrite(jid, stagedId)
  }, [])

  /**
   * Load a thread's persisted history from disk and merge it under the live
   * tail, so reopening a conversation (or relaunching the app) shows the full
   * history instead of an empty pane. Idempotent: persisted rows replace the
   * current buffer for that JID.
   */
  const loadHistory = useCallback(async (jid: string): Promise<void> => {
    if (!hasBridge) return
    const history = await codexa.whatsappListMessages(jid)
    if (!aliveRef.current || history.length === 0) return
    setMessages((prev) => ({ ...prev, [jid]: history.slice(-MAX_PER_JID) }))
  }, [])

  return { state, contacts, messages, connect, disconnect, setPaused, setAutoReply, refresh, loadHistory, getContactLearning, getKnowledgeCount, forgetContact, acceptStagedWrite, rejectStagedWrite }
}
