/**
 * WhatsApp workspace sync: realtime + boot catch-up.
 *
 * Regression suite for the Sep 26 → Oct 11 gap, whose root cause was the bulk
 * contact sync skipping EVERY privacy-`@lid` chat: LID-addressed DMs (including
 * the owner's migrated self-chat) never became workspace contacts unless a live
 * message happened to create them on the fly — so the workspace list, agent
 * context and mapping stayed stale while the synced store itself was live.
 *
 * Covered here (hermetic — a fake store reader, never the real messages.db):
 *   1. syncContactsFromStore includes message-backed LID DMs (engaged, lid set,
 *      never a fake `+number`), keeps phone/group behaviour, drops broadcasts.
 *   2. A real LID name is kept; a numeric store name falls back to the neutral
 *      label instead of a wrong-country number.
 *   3. backfillHistory copies every chat, reports fresh rows, dedups a repeat.
 *   4. A cooldown/in-flight skip schedules ONE retry instead of dropping the pass.
 *   5. bootSync works fully offline (no reader) without throwing.
 *   6. syncNow reports { contacts, freshMessages, transcripts }.
 */
import { describe, it, expect } from 'vitest'
import { EventBus } from '../main/core/EventBus'
import { WhatsAppBridge } from '../main/services/WhatsAppBridge'
import { defaultSettings } from '../shared/settings'
import type { Settings, DeepPartialSettings } from '../shared/settings'
import type { WhatsAppContact, WhatsAppDeadLetter, WhatsAppMessage } from '../shared/types'
import type { IChatService, IConfigService, WhatsAppPersistence } from '../main/contracts'
import type { WaStoreMessage } from '../main/services/whatsapp/waStore'

/** In-memory WhatsAppPersistence with real waId dedup (mirrors the repository). */
class FakeStore implements WhatsAppPersistence {
  readonly contacts = new Map<string, WhatsAppContact>()
  readonly msgs: WhatsAppMessage[] = []
  private readonly waIds = new Set<string>()

  upsertContact(c: WhatsAppContact): void {
    this.contacts.set(c.jid, { ...c })
  }
  listContacts(): WhatsAppContact[] {
    return [...this.contacts.values()].map((c) => ({ ...c }))
  }
  insertMessage(m: WhatsAppMessage, waId?: string | null): boolean {
    if (waId) {
      const key = `${m.jid}|${waId}`
      if (this.waIds.has(key)) return false
      this.waIds.add(key)
    }
    this.msgs.push({ ...m })
    return true
  }
  listMessages(jid: string): WhatsAppMessage[] {
    return this.msgs.filter((m) => m.jid === jid)
  }
  historyAnchors(): Array<{ jid: string; waId: string; fromMe: boolean; createdAt: number; count: number }> {
    return []
  }
  listOutbound(): Array<{ jid: string; texts: string[] }> {
    return []
  }
  replaceOutbound(): void {}
  insertDeadLetter(_e: { jid: string; text: string; reason: string; attempts: number }): void {}
  listDeadLetters(): WhatsAppDeadLetter[] {
    return []
  }
  clearAll(): void {
    this.contacts.clear()
    this.msgs.length = 0
    this.waIds.clear()
  }
}

function makeConfig(): IConfigService {
  const settings = defaultSettings()
  settings.whatsapp = { ...settings.whatsapp, enabled: false, autoReply: true, allowedJids: [], allowAll: true }
  return {
    get: () => settings,
    redacted: () => settings,
    save: (p: DeepPartialSettings): Settings => {
      if (p.whatsapp) Object.assign(settings.whatsapp, p.whatsapp)
      return settings
    },
    lastChange: () => null
  }
}

// The sync paths under test never start a turn, so the chat service is unused.
const noopChat = {} as unknown as IChatService

const T0 = Date.UTC(2026, 9, 10, 12, 0, 0)

function storeMsg(id: string, content: string, fromMe: boolean, ts: number, sender = 'peer'): WaStoreMessage {
  return { id, sender, content, fromMe, timestamp: ts, mediaType: '', filename: '', origin: '' }
}

interface FakeChatRow {
  jid: string
  name: string
  lastMessageTime: number
}

/** Minimal fake of WhatsAppStoreReader: only what the sync paths touch. */
function fakeReader(rows: FakeChatRow[], msgsByChat: Record<string, WaStoreMessage[]>): {
  listChats: (opts?: { withMessagesOnly?: boolean }) => FakeChatRow[]
  listMessages: (jid: string, limit?: number) => WaStoreMessage[]
  listAllMessages: (jid: string) => WaStoreMessage[]
  countMessages: (jid: string) => number
  listOwnerMessages: (limit: number, chatJid?: string) => WaStoreMessage[]
  getMessage: (chatJid: string, id: string) => WaStoreMessage | null
} {
  return {
    listChats: () => rows.map((r) => ({ ...r })),
    listMessages: (jid: string, limit = 200) => (msgsByChat[jid] ?? []).slice(-limit),
    listAllMessages: (jid: string) => [...(msgsByChat[jid] ?? [])],
    countMessages: (jid: string) => (msgsByChat[jid] ?? []).length,
    listOwnerMessages: () => [],
    getMessage: () => null
  }
}

function bridgeWithReader(store: FakeStore, reader: unknown, runtime?: unknown): { bridge: WhatsAppBridge; b: any } {
  const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), store)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const b: any = bridge as any
  b.reader = reader
  if (runtime !== undefined) b.runtime = runtime
  return { bridge, b }
}

/** Fake runtime: download() resolves pre-canned bytes per message id. */
function fakeRuntime(files: Record<string, { bytes: string; mime: string }>): any {
  const fs = require('node:fs')
  const os = require('node:os')
  const path = require('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-media-'))
  const paths: Record<string, string> = {}
  for (const [id, f] of Object.entries(files)) {
    const p = path.join(dir, `${id}.bin`)
    fs.writeFileSync(p, Buffer.from(f.bytes, 'utf8'))
    paths[id] = p
  }
  return {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    download: async (messageId: string, _chatJid: string): Promise<string | null> => paths[messageId] ?? null
  }
}

function mediaMsg(id: string, mediaType: string, filename: string, ts: number, fromMe = false): WaStoreMessage {
  return { id, sender: 'peer', content: '', fromMe, timestamp: ts, mediaType, filename, origin: '' }
}

const LID = '134982366425179@lid'
const PHONE = '919439435229@s.whatsapp.net'
const GROUP = '120363428600872443@g.us'

describe('WhatsApp workspace sync — LID contacts (Sep26–Oct11 gap)', () => {
  it('includes message-backed LID DMs as contacts; keeps phone/group rules; drops broadcasts', async () => {
    const store = new FakeStore()
    const { b } = bridgeWithReader(
      store,
      fakeReader(
        [
          { jid: LID, name: LID.split('@')[0] ?? '', lastMessageTime: T0 },
          { jid: PHONE, name: '', lastMessageTime: T0 },
          { jid: GROUP, name: 'Team Parivartan', lastMessageTime: T0 },
          { jid: 'status@broadcast', name: 'x', lastMessageTime: T0 }
        ],
        {}
      )
    )
    await b.syncContactsFromStore()

    const lid = store.contacts.get(LID)
    expect(lid).toBeDefined()
    expect(lid?.status).toBe('engaged')
    expect(lid?.kind).toBe('dm')
    expect(lid?.lid).toBe(LID)
    // Never a fake +number for a privacy id (the wrong-country bug).
    expect(lid?.phone).toBeUndefined()
    expect(lid?.name).not.toMatch(/^\+/)
    expect(lid?.display).not.toMatch(/^\+/)

    // Phone + group behaviour unchanged.
    expect(store.contacts.get(PHONE)?.phone).toBe('919439435229')
    expect(store.contacts.get(GROUP)?.kind).toBe('group')
    expect(store.contacts.has('status@broadcast')).toBe(false)
  })

  it('keeps a real LID name when the store has one', async () => {
    const store = new FakeStore()
    const { b } = bridgeWithReader(
      store,
      fakeReader([{ jid: LID, name: 'Sumeet Pragnyan Pradhan', lastMessageTime: T0 }], {})
    )
    await b.syncContactsFromStore()
    expect(store.contacts.get(LID)?.name).toBe('Sumeet Pragnyan Pradhan')
  })
})

describe('WhatsApp workspace sync — history backfill', () => {
  it('copies every chat, reports fresh rows, and dedups a repeat pass', async () => {
    const store = new FakeStore()
    const msgs: Record<string, WaStoreMessage[]> = {
      [LID]: [storeMsg('m1', 'hello', false, T0), storeMsg('m2', 'hi back', true, T0 + 1_000)],
      [GROUP]: [storeMsg('g1', 'meeting at 5', false, T0, 'alice')]
    }
    const { b } = bridgeWithReader(
      store,
      fakeReader(
        [
          { jid: LID, name: 'S', lastMessageTime: T0 + 1_000 },
          { jid: GROUP, name: 'G', lastMessageTime: T0 }
        ],
        msgs
      )
    )
    b.lastBackfillAt = 0
    expect(await b.backfillHistory()).toBe(3)
    // A repeat pass finds nothing new (waId dedup).
    b.lastBackfillAt = 0
    expect(await b.backfillHistory()).toBe(0)
    expect(store.msgs.filter((m) => m.jid === LID)).toHaveLength(2)
  })

  it('schedules exactly one retry when a pass is skipped by the cooldown', async () => {
    const store = new FakeStore()
    const { b } = bridgeWithReader(store, fakeReader([], {}))
    b.lastBackfillAt = Date.now()
    expect(await b.backfillHistory()).toBe(0)
    expect(b.backfillRetryTimer).not.toBeNull()
    // A second skip collapses onto the pending retry (no timer stacking).
    const first = b.backfillRetryTimer
    expect(await b.backfillHistory()).toBe(0)
    expect(b.backfillRetryTimer).toBe(first)
    clearTimeout(b.backfillRetryTimer)
    b.backfillRetryTimer = null
  })
})

describe('WhatsApp workspace sync — boot + manual re-sync', () => {
  it('bootSync works fully offline (no reader) without throwing', async () => {
    const bridge = new WhatsAppBridge(makeConfig(), noopChat, new EventBus(), new FakeStore())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b = bridge as any
    b.ensureReader = async (): Promise<null> => null
    await expect(b.bootSync()).resolves.toBeUndefined()
  })

  it('syncNow reports what changed', async () => {
    const store = new FakeStore()
    const { bridge, b } = bridgeWithReader(
      store,
      fakeReader(
        [{ jid: LID, name: 'Sumeet', lastMessageTime: T0 }],
        { [LID]: [storeMsg('m1', 'kaha result', false, T0)] }
      )
    )
    b.lastBackfillAt = 0
    const res = await bridge.syncNow()
    expect(res.contacts).toBe(1)
    expect(res.freshMessages).toBe(1)
    expect(res.transcripts).toBe(0) // no transcript writer without a chatDir dep
    expect(store.contacts.has(LID)).toBe(true)
  })
})

describe('WhatsApp media — arrival prefetch + full-kind attach', () => {
  it('onInbound prefetches the arriving file while keys are fresh', async () => {
    const store = new FakeStore()
    const rt = fakeRuntime({ 'vid-1': { bytes: 'FAKEVIDEO', mime: 'video/mp4' } })
    const { b } = bridgeWithReader(
      store,
      {
        listChats: () => [],
        listMessages: () => [],
        listAllMessages: () => [],
        countMessages: () => 0,
        listOwnerMessages: () => [],
        getMessage: () => null
      },
      rt
    )
    const seen: string[] = []
    b.fetchMedia = async (chatJid: string, id: string): Promise<unknown> => {
      seen.push(`${chatJid}|${id}`)
      return null
    }
    b.onInbound({
      type: 'message',
      id: 'vid-1',
      chatJid: '919000000001@s.whatsapp.net',
      sender: '919000000001@s.whatsapp.net',
      senderUser: '919000000001',
      senderName: 'Camper',
      fromMe: false,
      isGroup: false,
      chatName: '',
      content: '',
      timestamp: Date.now(),
      mediaType: 'video',
      filename: 'clip.mp4',
      mentions: []
    })
    // Prefetch is fire-and-forget: yield one macrotask so the void call lands.
    await new Promise((r) => setTimeout(r, 0))
    expect(seen).toContain('919000000001@s.whatsapp.net|vid-1')
  })

+  // Video bytes are NOT attached (the attachment gateway rejects video/*). What
  // matters is that the agent still SEES a still frame when one can be extracted,
  // and otherwise gets told exactly which saved file to open.
  it('prepareInboundMedia attaches a video STILL frame when ffmpeg produces one', async () => {
    const store = new FakeStore()
    const rt = fakeRuntime({ 'v-9': { bytes: 'FAKEVIDEO-BYTES', mime: 'video/mp4' } })
    const { b } = bridgeWithReader(store, fakeReader([], {}), rt)
    const fs = require('node:fs')
    const os = require('node:os')
    const path = require('node:path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-vid-'))
    const p = path.join(dir, 'clip.mp4')
    fs.writeFileSync(p, Buffer.from('FAKEVIDEO-BYTES'))
    const png = Buffer.from('89504e470d0a1a0a', 'hex')
    b.fetchMedia = async (): Promise<unknown> => ({
      path: p,
      relPath: 'media/v-9_clip.mp4',
      name: 'clip.mp4',
      kind: 'video',
      size: 15,
      preview: `data:image/png;base64,${png.toString('base64')}`,
      previewMime: 'image/png'
    })
    const out = await b.prepareInboundMedia(
      { mediaType: 'video', id: 'v-9', filename: 'clip.mp4', chatJid: 'x', content: '', fromMe: false },
      '919000000001@s.whatsapp.net'
    )
    expect(out.attachment).not.toBeNull()
    expect(out.attachment?.kind).toBe('image')
    expect(out.note).toContain('still frame')
  })

  it('prepareInboundMedia attaches a forwardable DOCUMENT inline (gateway-safe)', async () => {
    const store = new FakeStore()
    const rt = fakeRuntime({ 'd-9': { bytes: '%PDF-1.4 fake', mime: 'application/pdf' } })
    const { b } = bridgeWithReader(store, fakeReader([], {}), rt)
    const fs = require('node:fs')
    const os = require('node:os')
    const path = require('node:path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-doc-'))
    const p = path.join(dir, 'invoice.pdf')
    fs.writeFileSync(p, Buffer.from('%PDF-1.4 fake'))
    b.fetchMedia = async (): Promise<unknown> => ({ path: p, name: 'invoice.pdf', kind: 'document', size: 13 })
    const out = await b.prepareInboundMedia(
      { mediaType: 'document', id: 'd-9', filename: 'invoice.pdf', chatJid: 'x', content: '', fromMe: false },
      '919000000001@s.whatsapp.net'
    )
    expect(out.attachment).not.toBeNull()
    expect(out.attachment?.kind).toBe('file')
    expect(out.attachment?.mime).toBe('application/pdf')
  })

  // Audio/video are deliberately NOT attached as `kind:'file'` bytes.
  // `prepareChatAttachments` REJECTS audio/* and video/* outright (see
  // attachment-input-contract.test.ts), so attaching them here threw an
  // AttachmentInputError that failed the ENTIRE inbound turn — the reported
  // "voice note / video breaks the reply" symptom. The file is still saved in
  // the chat folder and NAMED in the note so the agent opens it with a tool.
  it('prepareInboundMedia references audio/video by saved path instead of attaching unsupported bytes', async () => {
    const store = new FakeStore()
    const rt = fakeRuntime({ 'a-9': { bytes: 'FAKEAUDIO-BYTES', mime: 'audio/ogg' } })
    const { b } = bridgeWithReader(store, fakeReader([], {}), rt)
    const fs = require('node:fs')
    const os = require('node:os')
    const path = require('node:path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-aud-'))
    const p = path.join(dir, 'note.ogg')
    fs.writeFileSync(p, Buffer.from('FAKEAUDIO-BYTES'))
    b.fetchMedia = async (): Promise<unknown> => ({ path: p, name: 'note.ogg', kind: 'audio', size: 15 })
    const out = await b.prepareInboundMedia(
      { mediaType: 'audio', id: 'a-9', filename: 'note.ogg', chatJid: 'x', content: '', fromMe: false },
      '919000000001@s.whatsapp.net'
    )
    expect(out.attachment).toBeNull()
    expect(out.note).toContain('note.ogg')
    expect(out.note).toContain('transcribe_audio')
  })

  it('collectRecentMedia names non-attachable files instead of attaching them', async () => {
    const store = new FakeStore()
    const { b } = bridgeWithReader(
      store,
      fakeReader([], {
        '919000000001@s.whatsapp.net': [mediaMsg('m-vid', 'video', 'clip.mp4', T0)]
      }),
      fakeRuntime({})
    )
    const fs = require('node:fs')
    const os = require('node:os')
    const path = require('node:path')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-recent-'))
    const p = path.join(dir, 'clip.mp4')
    fs.writeFileSync(p, Buffer.from('VIDBYTES'))
    b.fetchMedia = async (): Promise<unknown> => ({ path: p, name: 'clip.mp4', kind: 'video', size: 8 })
    const out = await b.collectRecentMedia('919000000001@s.whatsapp.net')
    // Named, so the agent knows the clip exists and where it lives…
    expect(out.labels).toHaveLength(1)
    expect(out.labels[0]?.label).toContain('clip.mp4')
    // …but NOT attached, so the turn cannot be rejected by the attachment gateway.
    expect(out.attachments).toHaveLength(0)
  })
  it('does not attach the owner\'s OWN media as "recent media" for the counterpart', async () => {
    const store = new FakeStore()
    const { b } = bridgeWithReader(
      store,
      fakeReader([], {
        // Om shared his OWN baby-clothes photo from his phone; the contact only
        // ever SAID "👋🏻". The photo is Om's, not the contact's — feeding it as
        // "recent media in this chat" makes the agent treat Om's photo as the
        // counterpart's contribution (exactly the 2026-11-08 failure where the
        // agent invented baby-clothes advice for a greeting).
        '919000000001@s.whatsapp.net': [
          { ...mediaMsg('m-owner-photo', 'image', 'baby.jpg', T0, true), origin: 'owner' },
          { ...mediaMsg('m-contact-hi', 'text' as string, '' as string, T0 + 1, false) } as unknown as WaStoreMessage,
        ]
      })
    )
    b.fetchMedia = async (): Promise<unknown> => ({
      path: '/tmp/wa-test-baby.jpg',
      relPath: 'media/m-owner-photo_baby.jpg',
      name: 'baby.jpg',
      kind: 'image',
      size: 1000,
      preview: 'data:image/png;base64,AAAA',
      previewMime: 'image/png'
    })
    const out = await b.collectRecentMedia('919000000001@s.whatsapp.net', 'm-contact-hi')
    // The owner's photo must NOT ride along as the counterpart's context…
    expect(out.attachments).toHaveLength(0)
    expect(out.labels).toHaveLength(0)
    // …but the prompt must still be able to say, honestly, that the OWNER shared it
    // when the turn envelope mentions it; nothing here fabricates a contact share.
    expect(out.labels.join(' ')).not.toMatch(/LOOK at it/i)
  })
  it('keeps a genuinely INBOUND image as recent media, labelled from the counterpart', async () => {
    const store = new FakeStore()
    const { b } = bridgeWithReader(
      store,
      fakeReader([], {
        '919000000001@s.whatsapp.net': [
          { ...mediaMsg('m-contact-photo', 'image', 'baby.jpg', T0, false), origin: '' }
        ]
      })
    )
    b.fetchMedia = async (): Promise<unknown> => ({
      path: '/tmp/wa-test-contact.jpg',
      relPath: 'media/m-contact-photo_baby.jpg',
      name: 'baby.jpg',
      kind: 'image',
      size: 1000,
      preview: 'data:image/png;base64,AAAA',
      previewMime: 'image/png'
    })
    const out = await b.collectRecentMedia('919000000001@s.whatsapp.net', 'some-other-id')
    expect(out.attachments).toHaveLength(1)
    expect(out.labels[0]?.label).toMatch(/attached below/i)
  })
})

describe('WhatsApp deep history — rotation covers every chat', () => {
  it('restarts the rotation once every known chat has been asked', async () => {
    const store = new FakeStore()
    const chats = ['a@s.whatsapp.net']
    const { b } = bridgeWithReader(
      store,
      {
        listChats: () => chats.map((jid) => ({ jid, name: jid, lastMessageTime: T0 })),
        listMessages: () => [],
        listAllMessages: () => [],
        countMessages: () => 0,
        listOwnerMessages: () => [],
        getMessage: () => null
      },
      null
    )
    b.runtime = {
      requestHistory: async (): Promise<unknown> => ({ ok: true }),
      isRunning: () => true
    }
    // Pretend TS-private access like the rest of this file.
    b.isConnected = () => false // keep loop body unentered; we assert rotation only
    b.deepHistoryRunning = false
    b.historyRequested = new Set<string>(chats)
    // isConnected false would break before add; flip to enter loop once.
    b.isConnected = () => true
    await b.deepHistorySync()
    // Rotation restarted and the chat re-asked.
    expect(b.historyRequested.size).toBe(1)
  })
})
