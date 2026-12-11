/**
 * WHATSAPP FOLLOW-UP ITEM 4 — quote/reaction population + two IPCs.
 *
 * Pins the Item 4 batch (NOT RUN — no node_modules in this extracted copy,
 * so these are source/behavioural guards for the owner's side to run with
 * `npm test`):
 *
 *   Quotes: the bridge resolves a live message's quoted context
 *   (`resolveQuoted`, store-first with the event's quotedText as fallback)
 *   and attaches it on the live emit paths (DM inbound contact + owner,
 *   group, send() first chunk, sendMedia()), so the quote block the
 *   renderer already had renders above a reply. The deliverReply
 *   placeholder-EDIT path stays unquoted (the Go edit branch drops quotes).
 *   PERSISTED (v43): the quote is stored with the message — Go
 *   `messages.quoted_id/quoted_text/quoted_sender` + local
 *   `whatsapp_messages.quoted_*` — and reloaded on a history read, so a
 *   restart keeps it. `quotedByMessage` is now only the live cache,
 *   re-hydrated from stored rows on a history load. `quoted.sender` is the
 *   sender JID (the durable key); the display name re-resolves at read time.
 *
 *   Reactions: `applyReaction` records sender-keyed reactions in memory
 *   (empty emoji = removal) and re-emits the target message — built from
 *   the synced store row via `storeRowToMessage` — on the bus so the pane
 *   updates live; the renderer merges it by waId (see `useWhatsApp`).
 *   PERSISTED (v43): every reaction is also written to the stores (Go
 *   `reactions` table + local `whatsapp_reactions`, one row per
 *   (message, sender)), and the thread read attaches the stored per-emoji
 *   aggregates, so a restart keeps the chips. The agent's own `react()`
 *   now records the reaction itself — whatsmeow does not echo our own
 *   reaction back as an event.
 *
 *   (a) `whatsapp:knowledge-count`: a live COUNT(*) over the chat's exact
 *       KG scope (`whatsapp#<jid>`), via KnowledgeRepository.countForScope
 *       → KnowledgeService.countForScope → IPC → the Memory panel. Null
 *       when the store cannot count — the panel keeps its '—'.
 *   (b) `whatsapp:media-saved`: is THIS chat's media message in
 *       ukg_assets? Backed by the bridge's `isMediaSaved` — the
 *       chat-scoped asset id first, then `getAssetByMessageId` accepted
 *       only when the row's contact/group id IS this chat. The 'Saved in
 *       Codexa' badge is driven by it, with the loaded-branch proxy kept
 *       only when the IPC is unavailable.
 *
 * HARNESS NOTES (assumptions a typecheck/test run still has to settle):
 *   • The bridge is constructed with stub config/chat/bus/store; no
 *     transport is ever started (`autoReply: false` makes `process()`
 *     return before any agent turn). `messages()` dynamically imports
 *     waRuntime (ensureReader) — it must load under vitest for the
 *     reaction test.
 *   • `emitContacts` arms a 250ms timer on every markEngaged; the stub bus
 *     just captures it — harmless, no fake timers are used.
 *   • The reaction re-emit needs the synced store row; with no Go store in
 *     the test the row is absent, so the re-emit is pinned by a source
 *     guard, not a live assertion.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WhatsAppBridge, type WhatsAppBridgeDeps } from '../main/services/WhatsAppBridge'
import type { WaRuntimeMessage, WaRuntimeReaction } from '../main/services/whatsapp/waRuntime'
import { KnowledgeService } from '../main/knowledge/KnowledgeService'
import type {
  IChatService,
  IConfigService,
  IEventBus,
  IIdentityService,
  KnowledgePersistence,
  WhatsAppPersistence
} from '../main/contracts'
import type { WhatsAppMessage } from '../shared/types'

const DM_JID = '12125551212@s.whatsapp.net'
const GROUP_JID = '123456789012345@g.us'
const TARGET_ID = '3EB0TARGET'
const A_JID = '12125551212@s.whatsapp.net'
const B_JID = '12125559999@s.whatsapp.net'

type BusHit = { event: string; payload: unknown }

function makeBus() {
  const hits: BusHit[] = []
  const bus = {
    emit: (event: string, payload?: unknown) => {
      hits.push({ event, payload })
    },
    on: () => () => {},
    removeAllListeners: () => {}
  } as unknown as IEventBus
  return { bus, hits }
}

function makeConfig() {
  return {
    get: () => ({
      whatsapp: {
        enabled: true,
        autoReply: false,
        allowAll: false,
        allowedJids: [],
        thinkingIndicator: 'none'
      }
    }),
    save: () => {},
    redacted: () => ({})
  } as unknown as IConfigService
}

function makeChat() {
  return {
    start: async () => ({ taskId: 't1' }),
    cancel: () => {}
  } as unknown as IChatService
}

function makeStore(rowsFor: (jid: string) => WhatsAppMessage[]) {
  return {
    insertMessage: () => true,
    listMessages: (jid: string) => rowsFor(jid),
    upsertContact: () => {},
    listContacts: () => [],
    replaceOutbound: () => {},
    listOutbound: () => [],
    insertDeadLetter: () => {},
    listDeadLetters: () => [],
    clearAll: () => {},
    historyAnchors: () => []
  } as unknown as WhatsAppPersistence
}

function makeBridge(deps: WhatsAppBridgeDeps = {}) {
  const { bus, hits } = makeBus()
  const bridge = new WhatsAppBridge(makeConfig(), makeChat(), bus, makeStore(() => []), undefined, deps)
  return { bridge, hits }
}

function makeBridgeWithRows(rows: WhatsAppMessage[], deps: WhatsAppBridgeDeps = {}) {
  const { bus, hits } = makeBus()
  const bridge = new WhatsAppBridge(makeConfig(), makeChat(), bus, makeStore(() => rows), undefined, deps)
  return { bridge, hits }
}

/** In-memory stand-in for the v43 local store: rows + reactions, mirroring
 *  the real WhatsAppRepository contract — insert is ON CONFLICT DO NOTHING,
 *  listMessages attaches the stored quote and the per-emoji reaction
 *  aggregates, updateMessageQuote fills only a missing quote. */
function makePersistentStore() {
  const rows = new Map<string, WhatsAppMessage>()
  const reactions = new Map<string, Map<string, string>>() // messageId -> sender -> emoji
  const aggregate = (messageId: string): Array<{ emoji: string; count: number }> | undefined => {
    const bySender = reactions.get(messageId)
    if (!bySender || bySender.size === 0) return undefined
    const counts = new Map<string, number>()
    for (const emoji of bySender.values()) counts.set(emoji, (counts.get(emoji) ?? 0) + 1)
    return [...counts.entries()].map(([emoji, count]) => ({ emoji, count }))
  }
  const store = {
    insertMessage: (m: WhatsAppMessage, waId?: string) => {
      const id = waId ?? m.waId ?? ''
      if (!id || rows.has(id)) return false
      rows.set(id, { ...m, waId: id })
      return true
    },
    listMessages: (jid: string) => {
      const out: WhatsAppMessage[] = []
      for (const r of rows.values()) {
        if (r.jid !== jid) continue
        const chips = aggregate(r.waId ?? '')
        out.push({ ...r, ...(chips ? { reactions: chips } : {}) })
      }
      return out
    },
    upsertReaction: (messageId: string, _chatJid: string, sender: string, emoji: string, _timestamp: number) => {
      let bySender = reactions.get(messageId)
      if (!bySender) {
        bySender = new Map<string, string>()
        reactions.set(messageId, bySender)
      }
      // Mirror the bridge's live map: re-insert on a switch so the persisted
      // aggregate order tracks the current vote time, not the first vote.
      bySender.delete(sender)
      bySender.set(sender, emoji)
    },
    removeReaction: (messageId: string, sender: string) => {
      const bySender = reactions.get(messageId)
      if (!bySender) return
      bySender.delete(sender)
      if (bySender.size === 0) reactions.delete(messageId)
    },
    updateMessageQuote: (jid: string, waId: string, quoted: NonNullable<WhatsAppMessage['quoted']>) => {
      const row = rows.get(waId)
      if (!row || row.jid !== jid || row.quoted) return false
      rows.set(waId, { ...row, quoted })
      return true
    },
    upsertContact: () => {},
    listContacts: () => [],
    replaceOutbound: () => {},
    listOutbound: () => [],
    insertDeadLetter: () => {},
    listDeadLetters: () => [],
    clearAll: () => {},
    historyAnchors: () => []
  } as unknown as WhatsAppPersistence
  return { store, rows, reactions }
}

function makeBridgeWithPersistentStore(persistent: ReturnType<typeof makePersistentStore>) {
  const { bus, hits } = makeBus()
  const bridge = new WhatsAppBridge(makeConfig(), makeChat(), bus, persistent.store, undefined, {})
  return { bridge, hits }
}

function liveMessages(hits: BusHit[]): WhatsAppMessage[] {
  return hits.filter((h) => h.event === 'whatsapp:message').map((h) => h.payload as WhatsAppMessage)
}

const tick = () => new Promise<void>((r) => setImmediate(r))

// ── quotes — live emit paths carry the quoted reference ────────────────────

describe('quotes — live emit paths carry the quoted reference', () => {
  it('attaches the event quoted text to a DM inbound reply (store closed)', async () => {
    const { bridge, hits } = makeBridge()
    bridge.onInbound({
      type: 'message',
      id: '3EB0REPLY1',
      chatJid: DM_JID,
      sender: DM_JID,
      senderUser: '12125551212',
      senderName: 'Amit',
      fromMe: false,
      isGroup: false,
      chatName: 'Amit',
      content: 'sounds good, ship it',
      timestamp: 1_700_000_000_000,
      mediaType: '',
      filename: '',
      mentions: [],
      quotedId: '3EB0ORIG1',
      quotedText: 'should we ship it?'
    } as WaRuntimeMessage)
    await tick()
    const msgs = liveMessages(hits)
    expect(msgs).toHaveLength(1)
    // The store is closed in this harness, so the sender name cannot resolve
    // — the quote carries exactly the id + the event's quoted text, nothing
    // invented.
    expect(msgs[0]?.quoted).toEqual({ id: '3EB0ORIG1', text: 'should we ship it?' })
  })

  it('carries no quote block on a plain message', async () => {
    const { bridge, hits } = makeBridge()
    bridge.onInbound({
      type: 'message',
      id: '3EB0PLAIN1',
      chatJid: DM_JID,
      sender: DM_JID,
      senderUser: '12125551212',
      senderName: 'Amit',
      fromMe: false,
      isGroup: false,
      chatName: 'Amit',
      content: 'hi',
      timestamp: 1_700_000_000_001,
      mediaType: '',
      filename: '',
      mentions: []
    } as WaRuntimeMessage)
    await tick()
    const msgs = liveMessages(hits)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]?.quoted).toBeUndefined()
  })

  it('attaches the quote to a group reply too', async () => {
    const { bridge, hits } = makeBridge()
    bridge.onInbound({
      type: 'message',
      id: '3EB0GREPLY1',
      chatJid: GROUP_JID,
      sender: A_JID,
      senderUser: '12125551212',
      senderName: 'Amit',
      fromMe: false,
      isGroup: true,
      chatName: 'Family',
      content: 'me, I am coming',
      timestamp: 1_700_000_000_002,
      mediaType: '',
      filename: '',
      mentions: [],
      quotedId: '3EB0G1',
      quotedText: 'who is coming?'
    } as WaRuntimeMessage)
    await tick()
    const msgs = liveMessages(hits)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]?.quoted).toEqual({ id: '3EB0G1', text: 'who is coming?' })
  })
})

// ── reactions — sender-keyed, aggregated, removable, in memory ────────────

describe('reactions — sender-keyed, aggregated, removable, in memory', () => {
  const canned = (): WhatsAppMessage[] => [
    { jid: DM_JID, direction: 'inbound', text: 'hello', createdAt: 1, waId: TARGET_ID, authorKind: 'contact' }
  ]
  const applyOf = (bridge: WhatsAppBridge) =>
    (bridge as unknown as { applyReaction(e: WaRuntimeReaction): void }).applyReaction.bind(bridge)
  const reaction = (sender: string, emoji: string): WaRuntimeReaction => ({
    type: 'reaction',
    chatJid: DM_JID,
    sender,
    senderName: sender === A_JID ? 'Amit' : 'Priya',
    fromMe: false,
    targetId: TARGET_ID,
    emoji,
    timestamp: 1_700_000_000_001
  })

  it('aggregates two 👍 from two senders into one chip with count 2', async () => {
    const { bridge } = makeBridgeWithRows(canned())
    const apply = applyOf(bridge)
    apply(reaction(A_JID, '👍'))
    apply(reaction(B_JID, '👍'))
    const msgs = await bridge.messages(DM_JID)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]?.reactions).toEqual([{ emoji: '👍', count: 2 }])
  })

  it('moves one sender’s vote when they switch emoji', async () => {
    const { bridge } = makeBridgeWithRows(canned())
    const apply = applyOf(bridge)
    apply(reaction(A_JID, '👍'))
    apply(reaction(B_JID, '👍'))
    apply(reaction(A_JID, '❤️'))
    const msgs = await bridge.messages(DM_JID)
    expect(msgs[0]?.reactions).toEqual([
      { emoji: '👍', count: 1 },
      { emoji: '❤️', count: 1 }
    ])
  })

  it('drops the chip when the last reactor removes their reaction', async () => {
    const { bridge } = makeBridgeWithRows(canned())
    const apply = applyOf(bridge)
    apply(reaction(A_JID, '👍'))
    apply(reaction(A_JID, ''))
    const msgs = await bridge.messages(DM_JID)
    expect(msgs[0]?.reactions).toBeUndefined()
  })

  it('ignores a reaction with no target (and never throws)', async () => {
    const { bridge } = makeBridgeWithRows(canned())
    const apply = applyOf(bridge)
    expect(() =>
      apply({
        type: 'reaction',
        chatJid: DM_JID,
        sender: A_JID,
        senderName: 'Amit',
        fromMe: false,
        targetId: '',
        emoji: '👍',
        timestamp: 1_700_000_000_001
      })
    ).not.toThrow()
    const msgs = await bridge.messages(DM_JID)
    expect(msgs[0]?.reactions).toBeUndefined()
  })
})

// ── (b) isMediaSaved — chat-scoped asset lookup ────────────────────────────

describe('isMediaSaved — chat-scoped asset lookup', () => {
  const WA_ID = '3EB0PHOTO1'
  const OTHER_JID = '12125559999@s.whatsapp.net'

  it('returns true on the chat-scoped asset id hit', async () => {
    const { bridge } = makeBridge({
      ingestion: {
        getAsset: (assetId: string) =>
          assetId === `asset:wa:${DM_JID}:${WA_ID}` ? { asset_id: assetId, contact_id: DM_JID } : undefined,
        getAssetByMessageId: () => undefined
      } as unknown as WhatsAppBridgeDeps['ingestion']
    })
    await expect(bridge.isMediaSaved(DM_JID, WA_ID)).resolves.toBe(true)
  })

  it('accepts a getAssetByMessageId hit only when the row belongs to this chat', async () => {
    const { bridge } = makeBridge({
      ingestion: {
        getAssetByMessageId: (messageId: string) =>
          messageId === WA_ID ? { asset_id: `asset:wa:${DM_JID}:${WA_ID}`, contact_id: DM_JID } : undefined
      } as unknown as WhatsAppBridgeDeps['ingestion']
    })
    await expect(bridge.isMediaSaved(DM_JID, WA_ID)).resolves.toBe(true)
    // Same waId, another chat: the row is not this chat's, so it must not
    // read as saved — two chats can hold the same waId.
    await expect(bridge.isMediaSaved(OTHER_JID, WA_ID)).resolves.toBe(false)
  })

  it('returns false with no ingestion seam, no row, or an empty waId', async () => {
    const { bridge } = makeBridge()
    await expect(bridge.isMediaSaved(DM_JID, WA_ID)).resolves.toBe(false)
    await expect(bridge.isMediaSaved(DM_JID, '')).resolves.toBe(false)
    const withEmpty = makeBridge({
      ingestion: { getAssetByMessageId: () => undefined } as unknown as WhatsAppBridgeDeps['ingestion']
    })
    await expect(withEmpty.bridge.isMediaSaved(DM_JID, WA_ID)).resolves.toBe(false)
  })

  it('never throws when the lookup itself throws', async () => {
    const { bridge } = makeBridge({
      ingestion: {
        getAsset: () => {
          throw new Error('db down')
        }
      } as unknown as WhatsAppBridgeDeps['ingestion']
    })
    await expect(bridge.isMediaSaved(DM_JID, WA_ID)).resolves.toBe(false)
  })
})

// ── (a) KnowledgeService.countForScope — exact per-scope count ────────────

describe('KnowledgeService.countForScope — exact per-scope count', () => {
  const bus = { on: () => () => {}, emit: () => {} } as unknown as IEventBus
  const identity = {} as unknown as IIdentityService
  const scope = `whatsapp#${DM_JID}`

  it('returns the store count for the exact scope', () => {
    const store = {
      countForScope: (s: string) => (s === scope ? 7 : 0)
    } as unknown as KnowledgePersistence
    const svc = new KnowledgeService(store, bus, identity, () => '/tmp', () => undefined)
    expect(svc.countForScope(scope)).toBe(7)
    expect(svc.countForScope('whatsapp#other@s.whatsapp.net')).toBe(0)
  })

  it('returns null when the store predates the count query', () => {
    const store = {} as unknown as KnowledgePersistence
    const svc = new KnowledgeService(store, bus, identity, () => '/tmp', () => undefined)
    expect(svc.countForScope(scope)).toBeNull()
  })

  it('returns null with no store at all', () => {
    const svc = new KnowledgeService(null, bus, identity, () => '/tmp', () => undefined)
    expect(svc.countForScope(scope)).toBeNull()
  })
})

// ── IPC wiring — three-leg lockstep for both new channels ──────────────────

describe('IPC wiring — three-leg lockstep for both new channels', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const ipc = readFileSync(join(here, '..', 'shared', 'ipc.ts'), 'utf8')
  const preload = readFileSync(join(here, '..', 'preload', 'index.ts'), 'utf8')
  const backend = readFileSync(join(here, '..', 'main', 'backend', 'ipc.ts'), 'utf8')
  const contracts = readFileSync(join(here, '..', 'main', 'contracts.ts'), 'utf8')
  const repo = readFileSync(join(here, '..', 'main', 'db', 'repositories', 'KnowledgeRepository.ts'), 'utf8')
  const service = readFileSync(join(here, '..', 'main', 'knowledge', 'KnowledgeService.ts'), 'utf8')
  const bridgeSrc = readFileSync(join(here, '..', 'main', 'services', 'WhatsAppBridge.ts'), 'utf8')
  const view = readFileSync(join(here, '..', 'renderer', 'main', 'views', 'WhatsAppView.tsx'), 'utf8')
  const hook = readFileSync(join(here, '..', 'renderer', 'main', 'hooks', 'useWhatsApp.ts'), 'utf8')

  it('declares both channels + DTO + CodexaApi methods', () => {
    expect(ipc).toContain("whatsappKnowledgeCount: 'whatsapp:knowledge-count'")
    expect(ipc).toContain("whatsappMediaSaved: 'whatsapp:media-saved'")
    expect(ipc).toContain('export interface WhatsAppKnowledgeCountResult')
    expect(ipc).toContain('whatsappKnowledgeCount(jid: string): Promise<WhatsAppKnowledgeCountResult>')
    expect(ipc).toContain('whatsappMediaSaved(jid: string, waId: string): Promise<boolean>')
  })

  it('exposes both invokes from preload', () => {
    expect(preload).toContain('whatsappKnowledgeCount: (jid) => invoke(IPC.whatsappKnowledgeCount, jid)')
    expect(preload).toContain('whatsappMediaSaved: (jid, waId) => invoke(IPC.whatsappMediaSaved, jid, waId)')
  })

  it('registers both handlers in main', () => {
    expect(backend).toContain('handle(IPC.whatsappKnowledgeCount')
    expect(backend).toContain('handle(IPC.whatsappMediaSaved')
    expect(backend).toContain('countForScope?.(scope)')
    expect(backend).toContain('isMediaSaved?.(')
  })

  it('declares the optional service seams in contracts', () => {
    expect(contracts).toContain('isMediaSaved?(jid: string, waId: string): Promise<boolean>')
    expect(contracts).toContain('countForScope?(scope: string): number')
    expect(contracts).toContain('countForScope?(scope: string): number | null')
  })

  it('counts with a plain COUNT(*) on the existing kg_nodes table — no new store', () => {
    expect(repo).toContain('countForScope(scope: string): number')
    expect(repo).toContain('SELECT COUNT(*) AS n FROM kg_nodes WHERE invalidated_at IS NULL AND scope = ?')
    expect(service).toContain('countForScope(scope: string): number | null')
  })

  it('re-emits a reacted message from the synced store row (same mapping as the thread read)', () => {
    expect(bridgeSrc).toContain(
      "this.bus.emit('whatsapp:message', this.storeRowToMessage(chatJid, row, this.legacyAgentTexts(chatJid)))"
    )
    expect(bridgeSrc).toContain('private storeRowToMessage(jid: string, m: WaStoreMessage, legacy: ReadonlySet<string>)')
  })

  it('renderer: count fetch + IPC-driven badge + waId merge', () => {
    expect(view).toContain('getKnowledgeCount(selected)')
    expect(view).toContain("Knowledge nodes in this chat: {knowledgeCount === null ? '—' : knowledgeCount.toLocaleString()}.")
    expect(view).toContain('whatsappMediaSaved')
    expect(view).toContain('saved !== false')
    expect(view).toContain('saved === true')
    expect(view).not.toContain('no per-chat knowledge count is exposed to the renderer yet')
    expect(hook).toContain('list.findIndex((x) => x.waId === m.waId)')
    expect(hook).toContain('getKnowledgeCount')
  })
})

// ── persistence (v43) — quotes + reactions survive a restart ───────────────

describe('persistence (v43) — quotes + reactions survive a restart', () => {
  const applyOf = (bridge: WhatsAppBridge) =>
    (bridge as unknown as { applyReaction(e: WaRuntimeReaction): void }).applyReaction.bind(bridge)
  const reaction = (sender: string, emoji: string): WaRuntimeReaction => ({
    type: 'reaction',
    chatJid: DM_JID,
    sender,
    senderName: sender === A_JID ? 'Amit' : 'Priya',
    fromMe: false,
    targetId: TARGET_ID,
    emoji,
    timestamp: 1_700_000_000_001
  })
  const inboundReply = (): WaRuntimeMessage =>
    ({
      type: 'message',
      id: '3EB0REPLY1',
      chatJid: DM_JID,
      sender: DM_JID,
      senderUser: '12125551212',
      senderName: 'Amit',
      fromMe: false,
      isGroup: false,
      chatName: 'Amit',
      content: 'sounds good, ship it',
      timestamp: 1_700_000_000_000,
      mediaType: '',
      filename: '',
      mentions: [],
      quotedId: '3EB0ORIG1',
      quotedText: 'should we ship it?'
    }) as WaRuntimeMessage
  const seedTarget = (persistent: ReturnType<typeof makePersistentStore>) => {
    persistent.store.insertMessage(
      { jid: DM_JID, direction: 'inbound', text: 'hello', createdAt: 1, waId: TARGET_ID, authorKind: 'contact' },
      TARGET_ID
    )
  }

  it('quote persisted then reloaded from the store', async () => {
    const persistent = makePersistentStore()
    const { bridge } = makeBridgeWithPersistentStore(persistent)
    bridge.onInbound(inboundReply())
    await tick()
    // The live emit persisted the quote with the row…
    expect(persistent.rows.get('3EB0REPLY1')?.quoted).toEqual({ id: '3EB0ORIG1', text: 'should we ship it?' })
    // …and a history read (the local fallback — no Go store in this harness)
    // returns it, so the quote block renders after a restart.
    const msgs = await bridge.messages(DM_JID)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]?.quoted).toEqual({ id: '3EB0ORIG1', text: 'should we ship it?' })
  })

  it('reaction persisted then reloaded', async () => {
    const persistent = makePersistentStore()
    seedTarget(persistent)
    const { bridge } = makeBridgeWithPersistentStore(persistent)
    const apply = applyOf(bridge)
    apply(reaction(A_JID, '👍'))
    apply(reaction(B_JID, '👍'))
    // The live map wrote through to the store…
    expect(persistent.reactions.get(TARGET_ID)?.size).toBe(2)
    // …and a FRESH bridge on the same store (restart) reloads the chips.
    const restarted = makeBridgeWithPersistentStore(persistent)
    const msgs = await restarted.bridge.messages(DM_JID)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]?.reactions).toEqual([{ emoji: '👍', count: 2 }])
  })

  it('reaction removal persisted', async () => {
    const persistent = makePersistentStore()
    seedTarget(persistent)
    const { bridge } = makeBridgeWithPersistentStore(persistent)
    const apply = applyOf(bridge)
    apply(reaction(A_JID, '👍'))
    apply(reaction(A_JID, ''))
    expect(persistent.reactions.get(TARGET_ID)).toBeUndefined()
    const restarted = makeBridgeWithPersistentStore(persistent)
    const msgs = await restarted.bridge.messages(DM_JID)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]?.reactions).toBeUndefined()
  })

  it('restart simulation: fresh bridge hydrates quote + chips from the store', async () => {
    const persistent = makePersistentStore()
    seedTarget(persistent)
    const { bridge } = makeBridgeWithPersistentStore(persistent)
    bridge.onInbound(inboundReply())
    await tick()
    applyOf(bridge)(reaction(B_JID, '❤️'))
    const restarted = makeBridgeWithPersistentStore(persistent)
    const msgs = await restarted.bridge.messages(DM_JID)
    const byId = (id: string) => msgs.find((m) => m.waId === id)
    expect(byId('3EB0REPLY1')?.quoted).toEqual({ id: '3EB0ORIG1', text: 'should we ship it?' })
    expect(byId(TARGET_ID)?.reactions).toEqual([{ emoji: '❤️', count: 1 }])
  })

  it('backfill fills a missing quote but never clobbers a live-written one', () => {
    const persistent = makePersistentStore()
    const store = persistent.store
    // A row first written quoteless (pre-v43, or a path that carried none)…
    store.insertMessage(
      { jid: DM_JID, direction: 'inbound', text: 'old reply', createdAt: 1, waId: '3EB0OLD1', authorKind: 'contact' },
      '3EB0OLD1'
    )
    const quoted = { id: '3EB0ORIG1', text: 'should we ship it?' }
    expect(store.updateMessageQuote!(DM_JID, '3EB0OLD1', quoted)).toBe(true)
    expect(persistent.rows.get('3EB0OLD1')?.quoted).toEqual(quoted)
    // …but a second fill attempt is a no-op: the live-written quote stands.
    expect(store.updateMessageQuote!(DM_JID, '3EB0OLD1', { id: '3EB0OTHER', text: 'different' })).toBe(false)
    expect(persistent.rows.get('3EB0OLD1')?.quoted).toEqual(quoted)
  })
})

// ── persistence (v43) — migration + wiring source guards ───────────────────

describe('persistence (v43) — migration + wiring source guards', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const go = readFileSync(join(here, '..', '..', 'resources', 'whatsapp-mcp', 'whatsapp-bridge', 'main.go'), 'utf8')
  const db = readFileSync(join(here, '..', 'main', 'core', 'DatabaseService.ts'), 'utf8')
  const repo = readFileSync(join(here, '..', 'main', 'db', 'repositories', 'WhatsAppRepository.ts'), 'utf8')
  const waStore = readFileSync(join(here, '..', 'main', 'services', 'whatsapp', 'waStore.ts'), 'utf8')
  const contracts = readFileSync(join(here, '..', 'main', 'contracts.ts'), 'utf8')
  const bridgeSrc = readFileSync(join(here, '..', 'main', 'services', 'WhatsAppBridge.ts'), 'utf8')

  it('Go store: quoted columns + reactions table, migrated like origin', () => {
    expect(go).toContain('quoted_id TEXT')
    expect(go).toContain('quoted_text TEXT')
    expect(go).toContain('quoted_sender TEXT')
    expect(go).toContain('CREATE TABLE IF NOT EXISTS reactions (')
    expect(go).toContain('PRIMARY KEY (message_id, sender)')
    expect(go).toContain('func (store *MessageStore) StoreReaction(')
    expect(go).toContain('func (store *MessageStore) DeleteReaction(')
    expect(go).toContain('func (store *MessageStore) UpdateQuote(')
    // The quoted sender is the participant, not the message author.
    expect(go).toContain('ci.GetParticipant()')
  })

  it('Go store: reactions persist before the event is emitted', () => {
    expect(go).toContain('messageStore.StoreReaction(')
    expect(go).toContain('messageStore.DeleteReaction(')
  })

  it('local store: v43 adds quoted columns + whatsapp_reactions', () => {
    const version = Number(/const SCHEMA_VERSION = (\d+)/.exec(db)?.[1])
    expect(version).toBeGreaterThanOrEqual(43)
    expect(db).toContain('quoted_id TEXT')
    expect(db).toContain('whatsapp_reactions')
    expect(db).toContain('idx_wa_reactions_chat')
    expect(repo).toContain('upsertReaction(messageId: string, chatJid: string, sender: string, emoji: string, timestamp: number): void')
    expect(repo).toContain('removeReaction(messageId: string, sender: string): void')
    expect(repo).toContain('listReactions(jid: string): Array<{ messageId: string; emoji: string; count: number }>')
    expect(repo).toContain("updateMessageQuote(jid: string, waId: string, quoted: NonNullable<WhatsAppMessage['quoted']>): boolean")
  })

  it('waStore reader: quoted columns + aggregated reactions ride the thread read', () => {
    expect(waStore).toContain('quoted_id, quoted_text, quoted_sender')
    expect(waStore).toContain('reactionsByChat(db: Database.Database, chatJid: string)')
    expect(waStore).toContain('attachReactions(rows: WaStoreMessage[]')
  })

  it('bridge: reactions + quotes persist on the live paths, store is optional', () => {
    expect(bridgeSrc).toContain('this.store?.upsertReaction?.(targetId, chatJid, senderKey, emoji')
    expect(bridgeSrc).toContain('this.store?.removeReaction?.(targetId, senderKey)')
    expect(bridgeSrc).toContain('this.store?.updateMessageQuote?.(jid, m.id, m.quoted)')
    expect(bridgeSrc).toContain('if (m.waId && m.quoted) this.rememberQuoted(m.waId, m.quoted)')
    expect(bridgeSrc).toContain('whatsmeow does not echo our own reaction')
    // Optional on the contract so existing test doubles keep compiling.
    expect(contracts).toContain('upsertReaction?')
    expect(contracts).toContain('removeReaction?')
    expect(contracts).toContain('listReactions?')
    expect(contracts).toContain('updateMessageQuote?')
  })
})
